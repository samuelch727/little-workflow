import { parseArgs } from "node:util";
import { z } from "zod";
import {
  additionCursor, additionId, additionName, additionTitle, additionProblem, additionQuery, audience, detailResponse, listResponse, mutationResponse, triedResponse, triesResponse,
  includesAudience, previewResponse, safeAdditionResponse, type ManagedAddition, type ManagedAdditionDetail, type AdditionWho,
} from "../additions.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { connection as connectionOf, placeOptions, serverCommand, serverOptions, serverPlace, serverUsage, type ServerCommand } from "./additions-servers.js";
import { apiUrl, requestApi } from "./api.js";
import { CliError, memoryApiConnection } from "./auth.js";
import { readRoleList } from "./memory-access.js";
import { commandHint } from "./messages.js";
import { ruleFile, skillFolder, terminalJson } from "./skills.js";

export const additionsUsage = [
  "additions [--for <group>=<value> ...] [--agent <slug>] [--proposed] [--cursor <token>]",
  "additions add rule <name> (--text <text> | --file <path>) [--for <group>=<value> ...] [--agent <slug>] [--fixed] [--title <text>]",
  "additions add rule <name> --server <name> [--text <text> | --file <path>] [--hide <tool> ...] [--for <group>=<value> ...] [--agent <slug>]",
  "additions add skill <folder> [--for <group>=<value> ...] [--agent <slug>] [--fixed] [--title <text>]",
  "additions show <id> [--version <n>]",
  "additions set <id> [--text <text> | --file <path> | <folder>] [--hide <tool> ... | --hide-none] [--title <text> | --clear-title]",
  "additions tries <id>",
  "additions try <id>",
  "additions approve <id>",
  "additions restore <id> [--version <n>]",
  "additions remove <id>",
  "additions preview [--for <group>=<value> ...] [--person <id>] [--agent <slug>]",
  ...serverUsage,
].map(line => line + " [--project <slug>] [--json]");
export const groupAdminUsage = "settings group-admin-roles [--set <a,b> | --clear] [--project <slug>] [--json]";

const usage = () => new CliError(`Use ${commandHint("additions --help")} for addition commands.`);
const invalid = () => new CliError("LittleDB returned an invalid addition response.");
const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const common = { project: string, json: boolean, verbose: boolean, help: boolean };

export function selectors(entries: string[], person?: string): AdditionWho {
  const pairs = new Map<string, string>();
  if (person !== undefined) pairs.set("person", person);
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    const name = entry.slice(0, equals);
    if (equals < 1 || pairs.has(name)) throw new CliError("Use one --for group=value per group or person.");
    pairs.set(name, entry.slice(equals + 1));
  }
  const result = audience.safeParse(Object.fromEntries(pairs));
  if (!result.success) throw new CliError("Use --for group=value with a group name and a non-empty value.");
  return result.data;
}

type Command = {
  project: string | undefined;
  json: boolean | undefined;
  action: string;
  method: string;
  path: string;
  id?: string | undefined;
  cursor?: string | undefined;
  agent?: string | undefined;
  state?: "live" | "proposed";
  who: AdditionWho;
  version?: number | undefined;
  body?: () => Promise<object>;
};

function parse(argv: string[]): Command | ServerCommand | undefined {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      ...common, ...serverOptions, for: { ...string, multiple: true }, person: string, agent: string, proposed: boolean, cursor: string,
      fixed: boolean, file: string, text: string, version: string, title: string, "clear-title": boolean,
      server: string, hide: { ...string, multiple: true }, "hide-none": boolean,
    } });
  } catch {
    // Node's argument diagnostics can contain the supplied rule.
    throw usage();
  }
  const { positionals, values, tokens } = parsed;
  if (values.help) return;
  const [action = "list", id, target] = positionals;
  const { agent, proposed, fixed, version, text, file, project, json, server } = values;
  if (values.hide && values["hide-none"]) throw usage();
  const hide = values["hide-none"] ? [] : values.hide;
  const check = (length: number, ...allowed: string[]) => {
    const seen = new Set<string>();
    if (positionals.length !== length || positionals.some(arg => !arg.trim())) throw usage();
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if ((!Object.hasOwn(common, token.name) && !allowed.includes(token.name)) ||
          (!["for", "scope", "hide"].includes(token.name) && seen.has(token.name))) throw usage();
      seen.add(token.name);
    }
  };
  if (version !== undefined && (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version)))) {
    throw new CliError("Choose a positive integer with --version.");
  }
  if (agent !== undefined && !NAME_PATTERN.test(agent)) throw usage();
  if (values.title !== undefined && (values["clear-title"] || !additionTitle.safeParse(values.title).success)) throw usage();
  const title = values["clear-title"] ? null : values.title;
  const who = selectors(values.for ?? [], values.person);
  if (["sign-in", "sign-out", "test", "servers"].includes(action)) {
    return serverCommand(positionals, values, who, check);
  }
  const commonArgs = { project, json, who, version: version ? Number(version) : undefined };
  const path = "/v1/additions";
  if (action === "list" || action === "preview") {
    if (action === "list") check(positionals.length ? 1 : 0, "for", "agent", "proposed", "cursor");
    else {
      check(1, "for", "agent", "person");
      if (!values.for?.length && values.person === undefined) throw usage();
    }
    const query = additionQuery(who, agent, undefined, proposed ? "proposed" : undefined);
    if (values.cursor !== undefined) {
      if (!additionCursor.safeParse(values.cursor).success) throw usage();
      query.set("cursor", values.cursor);
    }
    return { ...commonArgs, action, method: "GET", cursor: values.cursor, agent, state: proposed ? "proposed" : "live",
      path: path + (action === "preview" ? "/preview" : "") + (query.size ? `?${query}` : "") };
  }
  const readRule = async () => {
    if (text === undefined && file === undefined) return {};
    const content = text ?? await ruleFile(file!);
    if (!content.trim() || Buffer.byteLength(content) > 65536) throw new CliError("Supply a non-empty rule of at most 64 KiB.");
    return { text: content };
  };
  const checkRule = () => {
    // What is said of a server, or which of its tools to hide, is enough.
    if (hide && text === undefined && file === undefined) return;
    if ((text === undefined) === (file === undefined) || file === "-" || file === "" || text?.trim() === "") throw usage();
  };
  if (action === "add") {
    if (id === "rule") {
      check(3, "for", "agent", "fixed", "file", "text", "title", "server", "hide");
      if (server === undefined ? hide : !server.trim()) throw new CliError("Say with --server whose tools to hide, or what the rule is about.");
      if (!additionName.safeParse(target).success) throw new CliError("Use 1–64 lowercase letters, digits or hyphens for the name.");
      checkRule();
    } else if (id === "skill") check(3, "for", "agent", "fixed", "title");
    else if (id === "server") {
      check(3, "for", "agent", "fixed", "title", ...placeOptions);
      if (!additionName.safeParse(target).success) throw new CliError("Use 1–64 lowercase letters, digits or hyphens for the name.");
    } else throw usage();
    const place = id === "server" ? serverPlace(values) : undefined;
    const body = async () => ({
      kind: id, who, agent, fixed, title,
      ...(id === "skill" ? await readSkill(target!) : { name: target, ...(place ?? { server, ...await readRule(), hide }) }),
    });
    return { ...commonArgs, action, method: "POST", path, body };
  }
  if (!additionId.safeParse(id).success) throw usage();
  const item = `${path}/${id}`;
  switch (action) {
    case "set": {
      const place = placeOptions.some(name => values[name] !== undefined) ? serverPlace(values) : undefined;
      if (place) check(2, "title", "clear-title", ...placeOptions);
      else if (target !== undefined) check(3, "title", "clear-title");
      else {
        check(2, "text", "file", "title", "clear-title", "hide", "hide-none");
        if (text !== undefined || file !== undefined || title === undefined) checkRule();
      }
      const body = async () => {
        if (place) return { ...place, title };
        if (target !== undefined) {
          const { description, files } = await readSkill(target);
          return { description, files, title };
        }
        if (text !== undefined || file !== undefined || hide) return { ...await readRule(), hide, title };
        return { title };
      };
      return { ...commonArgs, action, method: "PATCH", path: item, body, id };
    }
    case "show":
      check(2, "version");
      return { ...commonArgs, action, method: "GET", path: item + (version ? `?version=${version}` : ""), id };
    case "tries":
    case "try":
      check(2);
      return { ...commonArgs, action, method: action === "try" ? "POST" : "GET", path: item + "/tries", id, ...(action === "try" && { body: async () => ({}) }) };
    case "approve":
    case "restore":
      check(2, ...(action === "restore" ? ["version"] : []));
      return { ...commonArgs, action, method: "POST", path: item + "/" + action, id,
        body: async () => version ? { version: Number(version) } : {} };
    case "remove":
      check(2);
      return { ...commonArgs, action, method: "DELETE", path: item, id };
    default: throw usage();
  }
}

// Only the two scalar fields are metadata. Keep all authored files (including
// the original header) for the service's normalizeSkill pass.
async function readSkill(folder: string) {
  const files = await skillFolder(folder);
  const header = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(files["SKILL.md"] ?? "")?.[1];
  const problem = () => new CliError("Give SKILL.md a header with a valid name and a one-line description.");
  function field(key: string): string {
    const lines = header?.split(/\r?\n/).filter(line => line.startsWith(key + ":"));
    if (lines?.length !== 1) throw problem();
    const raw = lines[0]!.slice(key.length + 1).trim();
    if (raw.startsWith('"')) {
      try {
        const decoded = JSON.parse(raw);
        if (typeof decoded === "string") return decoded;
      } catch { /* Keep authored content out of errors. */ }
      throw problem();
    }
    if (raw.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(raw)) throw problem();
      return raw.slice(1, -1).replaceAll("''", "'");
    }
    if ("|>&*!{[".includes(raw.charAt(0))) throw problem();
    return raw;
  }
  const name = field("name");
  const description = field("description");
  if (!additionName.safeParse(name).success || !description.trim() || /[\r\n]/.test(description) || description.length > 1024) throw problem();
  return { name, description, files };
}

export async function additionConnection(project?: string) {
  const connection = await memoryApiConnection(project);
  if (connection.key.startsWith("ldb_") && connection.project !== undefined) {
    throw new CliError("A project key already selects its project. Omit --project and LITTLEDB_PROJECT.");
  }
  return connection;
}

export function describeAudience(who: AdditionWho) {
  return Object.entries(who).map(([name, raw]) => {
    const value = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
    return `${name}=${value}`;
  }).join(", ") || "everyone";
}

export function describeModelChoice({ model, reasoning }: { model?: string | undefined; reasoning?: string | undefined }) {
  const name = model?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ") ?? "the agent's own model";
  return [name, reasoning && `reasoning ${reasoning}`].filter(Boolean).join(" · ");
}

function describe(item: ManagedAddition) {
  const name = item.kind === "model"
    ? describeModelChoice(item)
    : item.name;
  return [item.id, item.kind, name, item.kind !== "model" && item.title, item.kind === "rule" && item.server && `about ${item.server}`, `for ${describeAudience(item.who)}`, item.agent && `agent ${item.agent}`, item.state,
    `v${item.version}`, item.fixed && "fixed", item.kind === "server" && connectionOf(item), item.problem].filter(Boolean).join(" · ");
}

function serverLines({ url, listed, header, description, tools }: Extract<ManagedAdditionDetail["addition"], { kind: "server" }>) {
  return [listed ? `${url} (${listed} in the project's list)` : url, header && `The key goes in the header ${header}`, description,
    tools?.include && `Only these tools: ${tools.include.join(", ")}`, tools?.exclude && `Not these tools: ${tools.exclude.join(", ")}`].filter(line => typeof line === "string" && line !== "") as string[];
}

function workflowLines({ handle, changes, description, policy, tools }: Extract<ManagedAdditionDetail["addition"], { kind: "workflow" }>["workflow"]) {
  return [`A better version of ${handle}:`, ...changes.map(change => `- ${change}`), "", description, ...(policy ? ["", "Its rules", policy] : []),
    "", tools.length ? `Its tools: ${tools.join(", ")}` : "It uses no tools."];
}

function contentLines(addition: ManagedAdditionDetail["addition"]) {
  switch (addition.kind) {
    case "rule":
      return [addition.text, ...(addition.hide?.length ? [`Hides these tools: ${addition.hide.join(", ")}`] : [])].filter(Boolean);
    case "server":
      return serverLines(addition);
    case "workflow":
      return workflowLines(addition.workflow);
    case "skill":
      return [addition.description, terminalJson(JSON.stringify(addition.files, null, 2))];
    case "model":
      return [];
  }
}

const words = (value: unknown) => (typeof value === "string" ? value : value == null ? "Nothing recorded" : JSON.stringify(value));
const TRYING = { held: "Waits for room under the spending limit.", waiting: "Starting.", running: "Answering.", canceled: "Stopped before it answered." };
function tryLines({ of, traceId, status, scoring, error, worker, asked, before, after, checks }: z.infer<typeof triesResponse>["tries"][number]) {
  const said = status === "done" ? words(after) : status === "failed" ? error ?? "It ended without an answer."
    : status === "waiting" && worker?.waiting ? worker.reason ?? "Waits until your app runs an eval worker." : TRYING[status];
  return ["", `Asked (${of}): ${words(asked)}`, `Before: ${words(before)}`, `With it${traceId ? ` (${traceId})` : ""}: ${said}`,
    ...checks.map(check => `${check.name}: ${check.before ?? "none"} before, ${check.after ?? "none"} with it`), ...(scoring ? ["Its EVALs still run."] : [])];
}

export async function runAdditions(argv: string[], write: (line: string) => void) {
  const command = parse(argv);
  if (!command) return write([
    ...additionsUsage.map(commandHint), "",
    "A server's sign-in opens in your browser. With --key, type or pipe the key: it never stands in the command.",
    "With --sign-in shared, one sign-in serves everybody the server is for. With person, each person signs in, in your app.",
    "The servers in the list are what people who use your app may pick from.",
    "With --server, a rule is about one MCP server: the agent reads it beside that server. --hide takes tools of the server away from these chats.",
    "Repeat --for to require all values. Use --for person=<id> with any groups your project requires.",
    "Preview needs --person <id> or at least one --for group=value.",
    "Adding without --for is for everyone. A skill folder needs SKILL.md with name and description.",
    "Use --title for a display name. Set --clear-title to remove it. A title change needs no new content.",
    "Only show reads rule text or files. Approval is a separate command. The server checks access.",
    "A review can also propose a better version of a workflow that the agent made in a chat. Approve uses it, and remove keeps the workflow as it is.",
    "What waits for a yes is tried on the chats that led to it: tries shows each answer before and with it, and try runs the missing ones.",
    "Read a later page with --cursor and the same filters. Terminal sign-ins need a current project admin.",
  ].join("\n"));
  const connection = await additionConnection(command.project);
  const print = (parsed: unknown, lines: string[]) => {
    write(command.json ? terminalJson(JSON.stringify(parsed)) : lines.join("\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => c === "\n" ? c : " "));
  };
  if ("run" in command) return command.run(async (schema, method, path, body) => {
    const raw = await requestApi(connection, method, apiUrl(connection.url, path), JSON.stringify(body), {
      publicProblem: (status, response) => additionProblem(status, response, connection.key, { ...body }),
    });
    const result: unknown = raw && JSON.parse(raw), parsed = schema.safeParse(result);
    if (!parsed.success || !safeAdditionResponse(result, connection.key)) throw invalid();
    return parsed.data;
  }, print);
  const body = await command.body?.();
  const raw = await requestApi(connection, command.method, apiUrl(connection.url, command.path), JSON.stringify(body), {
    publicProblem: (status, response) => additionProblem(status, response, connection.key, { ...body, who: command.who }),
  });
  if (!raw) throw invalid();
  const result: unknown = JSON.parse(raw);
  if (!safeAdditionResponse(result, connection.key)) throw invalid();
  if (command.action === "list") {
    const response = listResponse.safeParse(result);
    if (!response.success) throw invalid();
    const { additions, nextCursor } = response.data;
    if (nextCursor && nextCursor === command.cursor) throw invalid();
    if (additions.some(item => !includesAudience(item.who, command.who) || item.state !== command.state ||
        (command.agent !== undefined && item.agent !== command.agent))) throw invalid();
    const rows = additions.map(describe);
    if (nextCursor) rows.push("Next page: repeat your filters with --cursor " + nextCursor);
    return print(response.data, rows.length ? rows : ["No additions."]);
  }
  if (command.action === "preview") {
    const response = previewResponse.safeParse(result);
    if (!response.success) throw invalid();
    const { gets, replaced } = response.data;
    if (gets.some(item => !includesAudience(command.who, item.who))) throw invalid();
    return print(response.data, [...(gets.length ? gets.map(describe) : ["No matching additions."]),
      ...replaced.map(pair => `${pair.id} replaced by ${pair.by}`)]);
  }
  if (command.action === "show") {
    const response = detailResponse.safeParse(result);
    if (!response.success || response.data.addition.id !== command.id) throw invalid();
    const { addition, versions } = response.data;
    if (command.version && addition.selectedVersion !== command.version) throw invalid();
    return print(response.data, [describe(addition), `Showing v${addition.selectedVersion}. Versions: ${versions.map(item => item.number).join(", ")}`,
      ...contentLines(addition)]);
  }
  if (command.action === "tries") {
    const response = triesResponse.safeParse(result);
    if (!response.success) throw invalid();
    const { runs, tries } = response.data;
    return print(response.data, tries.length ? [`Tried on ${tries.length} ${tries.length === 1 ? "chat" : "chats"}.`, ...tries.flatMap(tryLines)]
      : [runs ? "Not tried yet. Start with " + commandHint(`additions try ${command.id}`) + "." : "It came from no chat, so there is nothing to try it on."]);
  }
  if (command.action === "try") {
    const response = triedResponse.safeParse(result);
    if (!response.success) throw invalid();
    const { started } = response.data;
    return print(response.data, [started ? `Trying it on ${started} ${started === 1 ? "chat" : "chats"}. See ${commandHint(`additions tries ${command.id}`)}.` : "Every chat has its answer already, or one is on its way."]);
  }
  const response = mutationResponse.safeParse(result);
  if (!response.success) throw invalid();
  if ("ok" in response.data) {
    if (response.data.id !== command.id) throw invalid();
    return print(response.data, [response.data.id]);
  }
  if (command.id && response.data.addition.id !== command.id) throw invalid();
  const { addition } = response.data;
  if (command.action === "add" && (!includesAudience(addition.who, command.who) || !includesAudience(command.who, addition.who))) throw invalid();
  print(response.data, [describe(addition)]);
}

export async function runGroupAdminRoles(argv: string[], write: (line: string) => void) {
  const help = commandHint(groupAdminUsage);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, tokens: true, options: { ...common, set: string, clear: boolean } });
  } catch { throw new CliError(help); }
  const { values, tokens } = parsed;
  if (values.help) return write(help);
  const flags = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
  if (new Set(flags).size !== flags.length || (values.clear && values.set !== undefined)) throw new CliError(help);
  const roles = values.clear ? [] : values.set === undefined ? undefined : readRoleList(values.set);
  if (roles && roles.length > 32) throw new CliError("Supply at most 32 group admin roles.");
  const connection = await additionConnection(values.project);
  const raw = await requestApi(connection, roles ? "PATCH" : "GET", apiUrl(connection.url, "/v1/settings"),
    roles ? JSON.stringify({ groupAdminRoles: roles }) : undefined);
  const result = raw && JSON.parse(raw);
  if (roles) {
    if (result?.ok !== true) throw invalid();
    return write(values.json ? JSON.stringify({ ok: true }) : "Group admin roles saved.");
  }
  // This project read also carries unrelated settings. Never print those here.
  const parsedRoles = z.array(z.string().regex(NAME_PATTERN)).safeParse(result?.settings?.groupAdminRoles);
  if (!parsedRoles.success || !safeAdditionResponse(parsedRoles.data, connection.key)) throw invalid();
  write(values.json ? JSON.stringify({ groupAdminRoles: parsedRoles.data }) : parsedRoles.data.join(", ") || "No group admin roles.");
}
