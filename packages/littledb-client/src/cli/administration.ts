import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { safeMessage } from "../network-diagnostics.js";
import { apiUrl, requestApi } from "./api.js";
import { auditAboutNames, auditGroupTargets, auditReadActions, isAuditAbout } from "./audit-groups.generated.js";
import { auditSentence, auditWords } from "./audit-history.generated.js";
import { chooseFirstProject, CliError, savedApiConnection, savedOrgApiConnection } from "./auth.js";
import { dollars } from "./format.js";
import { commandHint } from "./messages.js";
import { createProjectKey, gitWarning, listProjectKeys } from "./project-keys.js";

export const workflowGraphUsage = "workflows graph <slug> <branch> --version <id> [--project <slug>] [--json]";
const usage = {
  orgs: ["orgs show", "orgs create <name> [--slug <slug>]", "orgs rename <name>"],
  projects: ["projects [list]", "projects show [--project <slug>]", "projects members [--project <slug>]",
    "projects create <name> --slug <slug>", "projects rename <name> [--project <slug>]"],
  keys: ["keys list [--project <slug>]", "keys create <name> [--project <slug>] [--save-to <path>]"],
  audit: ["audit [--project <slug>] [--about <group>] [--since <7d|YYYY-MM-DD>] [--limit <1-100>] [--cursor <cursor>]"],
  spend: ["spend --by-day [--project <slug>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]"],
  "model-connections": ["model-connections list [--org | --project <slug>]", "model-connections presets [--org | --project <slug>]"],
};
type Command = keyof typeof usage;
export const administrationUsage = Object.values(usage).flat().map(line => line + " [--json]");
export function isAdministrationCommand(command: string | undefined): command is Command {
  return !!command && Object.hasOwn(usage, command);
}

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const cursor = z.string().max(4096).regex(/^[A-Za-z0-9_-]+$/);
const name = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const identity = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), name, slug });
const timestamp = z.iso.datetime();
const project = identity.extend({ createdAt: timestamp });
const role = z.string().regex(/^(?:owner|admin|member|viewer|unknown)(?:,(?:owner|admin|member|viewer))*$/);
const member = z.object({ role, count: z.number().int().positive() });
const keyMetadata = z.object({
  id: z.string().regex(/^mkey_[a-zA-Z0-9_-]+$/),
  scopes: z.array(z.enum(["read", "deploy", "manage"])),
  status: z.enum(["active", "revoked", "expired"]),
  createdAt: timestamp, expiresAt: timestamp.nullable(), lastUsedAt: timestamp.nullable(), revokedAt: timestamp.nullable(),
});
const eventLabel = z.string().regex(/^[a-zA-Z0-9._:-]+$/);
const event = z.object({ at: timestamp, action: eventLabel, targetType: eventLabel.nullable() });

function auditSince(value: string) {
  if (z.iso.date().safeParse(value).success) return value;
  if (!/^[1-9][0-9]{0,3}d$/.test(value)) return null;
  const from = new Date();
  from.setUTCDate(from.getUTCDate() - Number(value.slice(0, -1)));
  return from.toISOString().slice(0, 10);
}
const day = z.object({
  date: z.iso.date(), totalUsd: z.number(), calls: z.number(), inputTokens: z.number(), outputTokens: z.number(),
  reviews: z.number(), reviewGate: z.number(), judges: z.number(), themes: z.number(), guardrails: z.number(), assistant: z.number(),
});
const graphLabel = z.string().regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u);
const versionId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const graphStep = z.object({
  id: graphLabel.min(1), uses: graphLabel, needs: z.array(graphLabel),
  maxVisits: z.number().int().positive().optional(), targets: z.array(graphLabel).optional(),
  get steps() { return z.array(graphStep).optional(); },
});
const workflowGraph = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), steps: z.array(graphStep) }),
  z.object({ status: z.enum(["planning", "unavailable"]) }),
]);
const modelId = graphLabel.min(1).max(200).regex(/^[^\u0000-\u0020\u007f]+$/u);
const connectionSummary = z.object({
  id: z.string().regex(/^mc_[A-Za-z0-9_-]+$/), name: graphLabel.min(1), provider: slug,
  level: z.enum(["org", "project"]), status: z.enum(["connected", "untested", "failing"]), overridden: z.boolean(),
  models: z.object({ listed: z.array(modelId).nullable(), enabled: z.array(modelId), truncated: z.boolean() }),
});
const preset = z.object({ id: slug, label: name, popular: z.boolean(), api: z.enum(["openai", "anthropic"]) });

const option = { type: "string" } as const;
const date = z.iso.date().refine(value => value < "9999-12-31");
function parse(command: Command, args: string[]) {
  const help = usage[command].map(line => `Usage: ${commandHint(line)} [--json]`).join("\n") +
    (command === "audit" ? `\nFor --about, choose one of ${auditAboutNames.join(", ")}.` : "");
  const invalid = () => new CliError(help);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, tokens: true, options: {
      project: option, slug: option, limit: option, cursor: option, from: option, to: option, about: option, since: option, "save-to": option,
      "by-day": { type: "boolean" }, org: { type: "boolean" }, json: { type: "boolean" },
      verbose: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    throw invalid();
  }
  const { values, positionals, tokens } = parsed;
  if (values.help) return { usage: help } as const;
  const flags = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
  const check = (count: number, ...allowed: string[]) => {
    if (positionals.length !== count || new Set(flags).size !== flags.length ||
        flags.some(flag => !["json", "verbose", ...allowed].includes(flag))) throw invalid();
  };
  if (values.project !== undefined && !slug.safeParse(values.project).success) throw invalid();
  if (values.slug !== undefined && !slug.safeParse(values.slug).success) throw invalid();
  const [action, rawName] = positionals;
  let hasProject = false;
  switch (command) {
    case "orgs":
    case "projects":
      if (action === "create" || action === "rename") {
        hasProject = action === "rename" && command === "projects";
        check(2, ...(action === "create" ? ["slug"] : hasProject ? ["project"] : []));
        if (!name.safeParse(rawName).success || (command === "projects" && action === "create" && !values.slug)) throw invalid();
      } else if (command === "orgs" && action === "show") {
        check(1);
      } else if (command === "projects" && (action === "show" || action === "members")) {
        check(1, "project");
        hasProject = true;
      } else if (command === "projects" && (action === undefined || action === "list")) {
        check(action ? 1 : 0);
      } else throw invalid();
      break;
    case "keys":
      if (action === "create") {
        check(2, "project", "save-to");
        if (!name.safeParse(rawName).success || values["save-to"] === "") throw invalid();
      } else {
        check(1, "project");
        if (action !== "list") throw invalid();
      }
      hasProject = action === "create" || values.project !== undefined;
      break;
    case "audit":
      check(0, "project", "limit", "cursor", "about", "since");
      hasProject = values.project !== undefined;
      if (values.limit !== undefined && !/^(?:[1-9][0-9]?|100)$/.test(values.limit)) throw invalid();
      if (values.cursor !== undefined && !cursor.safeParse(values.cursor).success) throw invalid();
      if (values.about !== undefined && !isAuditAbout(values.about)) throw invalid();
      if (values.since !== undefined && auditSince(values.since) === null) throw invalid();
      break;
    case "spend": {
      check(0, "project", "by-day", "from", "to");
      hasProject = true;
      const { from, to } = values;
      if (!values["by-day"] || !date.optional().safeParse(from).success || !date.optional().safeParse(to).success) throw invalid();
      if (from && to && from > to) throw invalid();
      break;
    }
    case "model-connections":
      check(1, "org", "project");
      if ((action !== "list" && action !== "presets") || (values.org && values.project)) throw invalid();
      hasProject = !values.org;
      break;
  }
  return { action, text: rawName?.trim(), hasProject, ...values };
}

/** These fixed paths already accept the saved login. Keep generic `api` restricted to /v1. */
async function readExisting<T extends z.ZodType>(connection: { url: string; key: string }, path: string, schema: T): Promise<z.infer<T>> {
  const raw = await requestApi({ key: connection.key }, "GET", new URL(path, connection.url), undefined, { usingSavedLogin: true });
  const parsed = schema.safeParse(raw && JSON.parse(raw));
  if (!parsed.success) throw new CliError("LittleDB returned an invalid response.");
  const output = JSON.stringify(parsed.data);
  if (/(?:ldbm|ldbak|ldb)_[A-Za-z0-9_-]+|gcm2:/i.test(output) || safeMessage(output, [connection.key]) !== output) {
    throw new CliError("LittleDB returned an invalid response.");
  }
  return parsed.data;
}

function graphLines(steps: z.infer<typeof graphStep>[], indent = ""): string[] {
  return steps.flatMap(step => [
    `${indent}${step.id}\t${step.uses}` +
      (step.needs.length ? `\tneeds ${step.needs.join(", ")}` : "") +
      (step.targets?.length ? `\ttargets ${step.targets.join(", ")}` : "") +
      (step.maxVisits === undefined ? "" : `\tmax visits ${step.maxVisits}`),
    ...graphLines(step.steps ?? [], indent + "  "),
  ]);
}

export async function runWorkflowGraph(args: string[], print: (line: string) => void) {
  const help = `Usage: ${commandHint(workflowGraphUsage)}`;
  const invalid = () => new CliError(help);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      project: { type: "string", multiple: true }, version: { type: "string", multiple: true },
      json: { type: "boolean" }, verbose: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch { throw invalid(); }
  const { values, positionals } = parsed;
  if (values.help) return print(help);
  const [workflow, branch] = positionals;
  const project = values.project?.[0];
  const version = values.version?.[0];
  if (!workflow || !branch || positionals.length !== 2 || !NAME_PATTERN.test(workflow) || !NAME_PATTERN.test(branch) ||
      !version || !versionId.safeParse(version).success || values.version?.length !== 1 ||
      (project !== undefined && (values.project?.length !== 1 || !slug.safeParse(project).success))) throw invalid();
  const connection = await savedApiConnection(project);
  const path = `/api/projects/${connection.project}/workflows/${workflow}/branches/${branch}/graph?${new URLSearchParams({ versionId: version })}`;
  const data = await readExisting(connection, path, workflowGraph);
  print(values.json ? JSON.stringify(data) : (data.status === "ready" ? ["Ready", ...graphLines(data.steps)].join("\n") : data.status));
}

export async function runAdministration(command: Command, args: string[], print: (line: string) => void) {
  const opts = parse(command, args);
  if ("usage" in opts) return print(opts.usage);
  const connection = opts.hasProject ? await savedApiConnection(opts.project) : await savedOrgApiConnection();

  // Project selectors go only to project routes. Whitelist response fields for both output modes.
  async function request<T extends z.ZodType>(path: string, schema: T, method = "GET", body?: unknown): Promise<z.infer<T>> {
    const raw = await requestApi(connection, method, apiUrl(connection.url, path), JSON.stringify(body), { usingSavedLogin: true });
    const result = schema.safeParse(raw && JSON.parse(raw));
    if (!result.success || /(?:ldbm|ldbak|ldb)_[A-Za-z0-9_-]+/.test(JSON.stringify(result.data))) {
      throw new CliError("LittleDB returned an invalid response.");
    }
    return result.data;
  }
  const show = (data: unknown, lines: string[]) => print(opts.json ? JSON.stringify(data) : lines.join("\n") || "No results.");
  const named = (item: z.infer<typeof identity>) => `${item.slug}\t${item.name}`;
  const input = { name: opts.text, ...(opts.slug ? { slug: opts.slug } : {}) };

  switch (command) {
    case "orgs": {
      if (opts.action === "show") {
        const data = await readExisting(connection, "/api/org", z.object({ organization: identity.extend({ role }) }));
        return show(data, [`${named(data.organization)}\t${data.organization.id}\t${data.organization.role}`]);
      }
      if (opts.action === "create") {
        const data = await request("/v1/org", z.object({ organization: identity, project: identity }), "POST", input);
        return show(data, [`Created organization ${named(data.organization)}`, `First project ${named(data.project)}`]);
      }
      const data = await request("/v1/org", z.object({ organization: identity }), "PATCH", input);
      return show(data, [`Renamed organization ${named(data.organization)}`]);
    }
    case "projects": {
      if (opts.action === "create") {
        const data = await request("/v1/org/projects", z.object({ project }), "POST", input);
        const chosen = await chooseFirstProject(data.project);
        return show(data, [`Created project ${named(data.project)}`, ...(chosen ? ["Commands here now use this project."] : [])]);
      }
      if (opts.action === "rename") {
        const data = await request("/v1/settings", z.object({ ok: z.literal(true) }), "PATCH", input);
        return show(data, ["Project renamed."]);
      }
      if (opts.action === "show") {
        const data = await request("/v1/settings?projectOnly=true", z.object({ project: project.extend({ role }) }));
        return show(data, [`${named(data.project)}\t${data.project.id}\t${data.project.role}`]);
      }
      if (opts.action === "members") {
        const data = await request("/v1/members", z.object({ members: z.array(member) }));
        return show(data, data.members.map(m => `${m.role}\t${m.count}`));
      }
      const data = await request("/v1/org/projects", z.object({ projects: z.array(project) }));
      return show(data, data.projects.map(named));
    }
    case "keys": {
      if ("project" in connection && opts.action === "create") {
        const data = await createProjectKey(connection, opts.text!, opts["save-to"]);
        const warning = opts["save-to"] && gitWarning(opts["save-to"]);
        if (warning) process.stderr.write(`${warning}\n`);
        return show(data, "key" in data
          ? [`Key ${data.id} for ${data.project}. LittleDB shows it once.`, `LITTLEDB_URL=${data.url}`, `LITTLEDB_API_KEY=${data.key}`]
          : [`Key ${data.id} (${data.prefix}…) for ${data.project} is in ${data.file}.`]);
      }
      if ("project" in connection) {
        const data = await listProjectKeys(connection);
        return show(data, data.keys.map(k => [k.id, k.revokedAt ? "revoked" : "active", k.scopes.join(","), k.name, `${k.prefix}…`,
          k.lastUsedAt ? `last used ${k.lastUsedAt}` : "never used"].join("\t")));
      }
      const data = await request("/v1/org/management-keys", z.object({ keys: z.array(keyMetadata) }));
      return show(data, data.keys.map(k => `${k.id}\t${k.status}\t${k.scopes.join(",")}\texpires ${k.expiresAt ?? "never"}`));
    }
    case "audit": {
      const params = new URLSearchParams();
      if (opts.hasProject) params.set("history", "true");
      if (opts.limit) params.set("limit", opts.limit);
      if (opts.cursor) params.set("cursor", opts.cursor);
      const path = opts.hasProject ? "/v1/audit" : "/v1/org/audit";
      const data = await request(params.size ? path + "?" + params : path, z.object({ events: z.array(event), nextCursor: cursor.nullable() }));
      const since = opts.since && auditSince(opts.since);
      const cutoff = since ? Date.parse(since) : -Infinity;
      const group = opts.about ?? "anything";
      const reads = group === "reads";
      const targets = isAuditAbout(group) ? auditGroupTargets(group) : [];
      const events = data.events.filter(e => Date.parse(e.at) >= cutoff &&
        auditReadActions.some(action => action === e.action) === reads &&
        (!targets.length || e.targetType !== null && targets.includes(e.targetType)));
      const nextCursor = data.events.some(e => Date.parse(e.at) < cutoff) ? null : data.nextCursor;
      const lines = events.map(e => {
        const sentence = auditSentence(e.action);
        return `${e.at}\t${sentence.charAt(0).toUpperCase() + sentence.slice(1)}\t${e.targetType ? auditWords(e.targetType) : "—"}`;
      });
      if (nextCursor) lines.push(`Next page with --cursor ${nextCursor}`);
      return show({ events, nextCursor }, lines);
    }
    case "spend": {
      const params = new URLSearchParams({ byDay: "true" });
      if (opts.from) params.set("from", opts.from);
      if (opts.to) params.set("to", opts.to);
      const data = await request("/v1/usage/spend?" + params, z.object({ days: z.array(day) }));
      return show(data, data.days.map(d => `${d.date}\t${dollars(d.totalUsd)}\t${d.calls} calls`));
    }
    case "model-connections": {
      const scope = "project" in connection ? `/api/projects/${connection.project}` : "/api/org";
      const path = `${scope}/model-connections`;
      if (opts.action === "presets") {
        const data = await readExisting(connection, path + "/presets", z.object({ presets: z.array(preset) }));
        return show(data, data.presets.map(p => `${p.id}\t${p.label}\t${p.api}`));
      }
      const data = await readExisting(connection, path, z.object({ connections: z.array(connectionSummary) }));
      if (opts.org && data.connections.some(c => c.level !== "org")) throw new CliError("LittleDB returned an invalid response.");
      return show(data, data.connections.map(c => [
        `${c.name}\t${c.provider}\t${c.level}\t${c.status}${c.overridden ? "\toverridden" : ""}`,
        `  Enabled models: ${c.models.enabled.join(", ") || "none"}`,
        `  Stored model list: ${c.models.listed?.join(", ") || "none"}${c.models.truncated ? " (truncated)" : ""}`,
      ].join("\n")));
    }
  }
}
