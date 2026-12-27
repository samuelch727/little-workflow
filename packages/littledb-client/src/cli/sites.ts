import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, type Flags } from "./auth.js";
import { commandHint } from "./messages.js";
import { ApiError } from "./service-api.js";

export const sitesUsage = [
  "sites list [--project <slug>] [--json]",
  "sites add <name> --origin <origin> (--repository <owner/repo> | --hosted) [--agent <slug>] [--project <slug>] [--json]",
  "sites set <site-id> [--name <name>] [--origin <origin>] [--agent <slug>] [--publishers admins|members] [--repository <owner/repo> | --hosted] [--project <slug>] [--json]",
  "sites remove <site-id> --yes [--project <slug>] [--json]",
];

type Request = (flags: Flags, method: string, path: string, body: unknown, options: {
  responseError: (status: number, error: unknown) => Error;
}) => Promise<unknown>;

// Match littledb#1446 (7c8c85cd30766b9d9e988eb4ba81377ea750c738), rest/siteInput.ts.
// The server owns defaults, installed-agent checks and all authorization decisions.
function exactOrigin(value: string) {
  try {
    const url = new URL(value);
    return value === url.origin && !url.hostname.includes("*") && !url.hostname.endsWith(".") &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost"));
  } catch { return false; }
}

const siteId = z.string().regex(/^site_[0123456789abcdefghjkmnpqrstvwxyz]{26}$/);
const command = z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?: [a-zA-Z0-9._:/-]+)*$/);
const github = z.strictObject({
  kind: z.literal("github"),
  repository: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/),
  branch: z.string().max(200).regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
    .refine(s => !s.includes("..") && !s.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))),
  folder: z.string().max(256).refine(s => s === "." || s.split("/").every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))),
  publish: z.enum(["pull-request", "merge"]),
  setup: command.optional(), dev: command.optional(), check: command.optional(), port: z.number().int().min(1).max(65535).optional(),
});
const hosted = z.strictObject({ kind: z.literal("hosted") });
const fields = z.strictObject({
  name: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/u),
  origins: z.array(z.string().max(300).refine(exactOrigin)).min(1).max(16).refine(values => new Set(values).size === values.length),
  agent: z.string().regex(NAME_PATTERN),
  publishers: z.enum(["admins", "members"]),
  source: z.discriminatedUnion("kind", [github, hosted]),
});
const site = fields.extend({ id: siteId });
const githubInput = github.partial({ branch: true, folder: true, publish: true }).extend({
  port: z.string().regex(/^\d+$/).transform(Number).pipe(github.shape.port.unwrap()).optional(),
});
const create = fields.extend({
  publishers: fields.shape.publishers.optional(),
  source: z.discriminatedUnion("kind", [githubInput, hosted]),
});
const update = create.partial().refine(value => Object.keys(value).length > 0);
const list = z.strictObject({ sites: z.array(site).max(100) });
const single = z.strictObject({ site });
const removed = z.strictObject({ ok: z.literal(true) });

function describe(value: z.infer<typeof site>) {
  const { id, name, agent, publishers, origins, source } = value;
  const repo = source.kind === "hosted" ? "hosted" : [source.repository, source.branch, source.folder, source.publish].join(" ");
  return [id, name, origins.join(", "), agent, publishers, repo].join("  ");
}

function parseSites(args: string[]) {
  const usage = sitesUsage.map(line => commandHint(line)).join("\n") + [
    "", "List requires project read access. Changes require a project admin key or an organization key with manage access.",
    "Repeat --origin for up to 16 exact HTTPS origins or HTTP on localhost. On set this replaces all origins.",
    "Add defaults to --agent site-editor and --publishers admins. Both add and set take --publishers admins|members.",
    "On set, --repository or --hosted replaces the entire source. Include every override you want to keep.",
    "With --repository use --branch, --folder, --publish pull-request|merge, --setup, --dev, --check and --port.",
    "Defaults are main, . and pull-request. Only set accepts merge. Commands are stored as text.",
  ].join("\n");
  const string = { type: "string", multiple: true } as const;
  const boolean = { type: "boolean" } as const;
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      project: string, json: boolean, help: boolean, yes: boolean,
      name: string, origin: string, agent: string, publishers: string, hosted: boolean,
      repository: string, branch: string, folder: string, publish: string,
      setup: string, dev: string, check: string, port: string,
    } });
  } catch { throw new CliError(usage); }
  const { help, json, project, yes, hosted, origin, name, agent, publishers, ...repo } = parsed.values;
  if (help) return { help: usage };
  const [action, target] = parsed.positionals;
  const adding = action === "add";
  const edit = action === "set" || adding;
  const hasRepoOptions = Object.keys(repo).length > 0;
  if (!action || !["list", "add", "set", "remove"].includes(action) ||
      parsed.positionals.length !== (action === "list" ? 1 : 2) ||
      Object.entries(parsed.values).some(([key, values]) => Array.isArray(values) && key !== "origin" && values.length !== 1) ||
      (!edit && (name || origin || agent || publishers || hosted || hasRepoOptions)) ||
      (yes && action !== "remove") || (adding && name)) throw new CliError(usage);
  if ((action === "set" || action === "remove") && !siteId.safeParse(target).success) {
    throw new CliError("Use the exact site ID from sites list.");
  }
  if (action === "remove" && !yes) throw new CliError("Check the project and site ID with sites list, then confirm removal with --yes.");
  const flags: Flags = project ? { project: project[0]! } : {};
  const path = action === "set" || action === "remove" ? "/sites/" + target : "/sites";
  if (!edit) return { action, flags, path, json, target, method: action === "list" ? "GET" : "DELETE" };

  if (hosted ? hasRepoOptions : (adding || hasRepoOptions) && !repo.repository) {
    throw new CliError("Specify --repository owner/repo with GitHub options, or --hosted alone.");
  }
  if (adding && repo.publish?.[0] === "merge") throw new CliError("New sites start with pull requests. Only sites set accepts merge.");
  const source = hosted ? { kind: "hosted" } : repo.repository ? {
    kind: "github",
    ...Object.fromEntries(Object.entries(repo).map(([key, [value]]) => [key, value])),
  } : undefined;
  const result = (adding ? create : update).safeParse({
    ...(adding || name ? { name: adding ? target : name?.[0] } : {}),
    ...(origin && { origins: origin }),
    ...(agent || adding ? { agent: agent?.[0] ?? "site-editor" } : {}),
    ...(publishers && { publishers: publishers[0] }),
    ...(source && { source }),
  });
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".");
    throw new CliError(field ? "Invalid site setting (" + field + "). See sites --help." : "Choose a setting to change. See sites --help.");
  }
  if (Buffer.byteLength(JSON.stringify(result.data)) > 16 * 1024) throw new CliError("Site settings exceed 16 KiB.");
  return { action, flags, path, json, target, method: adding ? "POST" : "PATCH", body: result.data };
}

// #1446 returns missing installations as 404. Schema failures carry the reason
// in details, not the top-level message. Only display locally defined strings.
const refusal = z.strictObject({
  code: z.string(), message: z.string(),
  details: z.tuple([z.strictObject({ path: z.string(), message: z.string() })]).optional(),
});
const projectReason = "Name the organization for a project slug or use the project ID.";
const validationIssues = [
  { path: /^origins$/, message: "Remove duplicate origins." },
  { path: /^origins\.([0-9]|1[0-5])$/, message: "Use an exact HTTPS origin or HTTP on localhost." },
  { path: /^$/, method: "POST", message: "New sites start with pull requests." },
  { path: /^$/, method: "PATCH", message: "Choose a setting to change." },
];

function validationReason(method: string, status: number, error: unknown) {
  if ((method !== "POST" && method !== "PATCH") || (status !== 400 && status !== 404)) return;
  const parsed = refusal.safeParse(error);
  if (!parsed.success) return;
  const { code, message, details } = parsed.data;
  if (status === 404 && code === "not_found" && message === "Managed agent not found" && !details) {
    return "Managed agent not found. Use --agent to choose a managed agent installed in this project.";
  }
  if (status !== 400 || code !== "bad_request") return;
  if (message === projectReason && !details) return projectReason;
  if (message !== "Invalid request" || !details) return;
  const [issue] = details;
  return validationIssues.find(rule => (!rule.method || rule.method === method) &&
    rule.path.test(issue.path) && rule.message === issue.message)?.message;
}

class SiteRequestError extends CliError {}

function siteRequestError(method: string, status: number, error?: unknown) {
  if (status === 403 && method !== "GET") {
    return new SiteRequestError("LittleDB refused the change (403). Check the project and admin access. Terminal sign-in cannot change site settings. Nothing changed.");
  }
  return new SiteRequestError(validationReason(method, status, error) ??
    "LittleDB returned HTTP " + status + " for this site request. Check the project and site settings.");
}

export async function runSites(argv: string[], request: Request, write: (line: string) => void) {
  const input = parseSites(argv);
  if (input.help !== undefined) return write(input.help);
  const { flags, action, method, path, body, json, target } = input;
  const { LITTLEDB_PROJECT: project, LITTLEDB_API_KEY: key, LITTLEDB_MANAGEMENT_KEY: management } = process.env;
  if (project !== undefined && flags.project !== undefined && project !== flags.project) {
    throw new CliError("The --project selection conflicts with LITTLEDB_PROJECT.");
  }
  if ((key !== undefined && management !== undefined) ||
      (key !== undefined && !/^ldb_[a-zA-Z0-9_-]+$/.test(key)) ||
      (management !== undefined && !/^ldbm_[a-zA-Z0-9_-]+$/.test(management))) {
    throw new CliError("Choose one valid LittleDB project or management key.");
  }
  let response;
  try {
    response = await request(flags, method, path, body, {
      responseError: (status, error) => siteRequestError(method, status, error),
    });
  } catch (error) {
    // Never relay arbitrary server text, try another credential or start approval.
    if (error instanceof SiteRequestError) throw error;
    if (error instanceof ApiError) throw siteRequestError(method, error.status);
    if (error instanceof CliError) throw new CliError("Check the LittleDB origin, credential and project selection (--project).");
    throw new CliError("Could not confirm the site request. Check sites list before trying again.");
  }
  const show = (data: unknown, line: string) => write(json ? JSON.stringify(data, null, 2) : line);
  if (action === "list") {
    const result = list.safeParse(response);
    if (result.success) return show(result.data, result.data.sites.map(describe).join("\n") || "No sites in this project.");
  } else if (action === "remove") {
    const result = removed.safeParse(response);
    if (result.success) return show(result.data, "Removed site " + target + ".");
  } else {
    const result = single.safeParse(response);
    if (result.success && (action === "add" || result.data.site.id === target)) {
      return show(result.data, (action === "add" ? "Added " : "Updated ") + describe(result.data.site));
    }
  }
  throw new CliError("Unexpected response from LittleDB. Check sites list before trying again.");
}
