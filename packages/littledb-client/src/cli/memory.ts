import { parseArgs } from "node:util";
import { z } from "zod";
import { memoryGroups, groupsAgree, selectedCopy, type MemoryGroups } from "../memory-groups.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "../memory-environment.js";
import type { MemoryPurgeStatus } from "../memory.js";
import { apiUrl, requestApi } from "./api.js";
import { memoryApprovalUsage } from "./approvals.js";
import { CliError, memoryApiConnection, savedApiConnection } from "./auth.js";
import { accessEdits, layerAccess, waitingChanges, type LayerAccessCommand } from "./memory-access.js";
import { attachmentsPath, changeLayerAttachment, type LayerAttachmentCommand } from "./memory-attachments.js";
import { memoryDocumentUsage, memoryFileId, reviewDocumentUsage, runMemoryDocuments, uploadDocument, type MemoryDocumentCommand, type MemoryDocumentUpload } from "./memory-documents.js";
import { checkLayer, resolveLayer } from "./memory-layer.js";
import { showTidy, showTidyRound, tidyClaimReceipt, tidyList, tidyUndoReceipt } from "./memory-tidy.js";

const layerHelp = "For <layer> and --layer, use an ID or the exact slug from littledb memory layers in this project.";
export const memoryUsage = [
  "memory people [--layer <layer>] [--q <text>] [--env <name>]",
  "memory people open <user> [--group name=value ...] [--layer <layer>] [--agent <slug-or-id> [--scope <scope>]] [--env <name>]",
  "memory people forget <user> [--group name=value ...] [--env <name>] --yes",
  "memory people forget <user> --agent <slug> [--scope <scope>] [--group name=value ...] [--env <name>] --yes",
  "memory list <layer> [--group name=value ...] [--env <name>]",
  ...memoryDocumentUsage,
  "memory pin <file> [--env <name>]",
  "memory unpin <file> [--env <name>]",
  "memory roles",
  "memory layers [--agent <slug>]",
  "memory layers starter",
  "memory changes [--waiting] [--env <name>]",
  reviewDocumentUsage,
  "memory layer publish <layer>",
  "memory layer attach <layer> --agent <slug>",
  "memory layer detach <layer> --agent <slug>",
  "memory layer access <layer>",
  "memory layer set <layer> [--role name=level ...] [--remove-role name ...] [--signed-in <level>] [--anyone <level>]",
  "memory layer set <layer> --learn off|daily|weekly [--finds save|wait]",
  "memory layer set <layer> --finds save|wait",
  "memory layer set <layer> --tidy off|weekly",
  "memory learn list <layer>",
  "memory learn undo <layer> <run>",
  "memory tidy <layer> [--person <user>] [--group name=value ...] [--env <name>]",
  "memory tidy list <layer> [--group name=value ...] [--env <name>]",
  "memory tidy show <tidy> [--env <name>]",
  "memory tidy show <round> --round",
  "memory tidy undo <tidy> [--env <name>]",
  "memory tidy undo <round> --round",
  "memory env list",
  "memory env create <name>",
  "memory env use <name> --agent <slug> --branch <branch>",
  "memory env unassign --agent <slug> --branch <branch>",
  "memory env layer <name> <layer> (--own | --reads-production)",
  "memory env clear <name> --yes",
];

type MemoryRequest = {
  method: string; path: string; body?: object;
  open?: { user: string; groups: MemoryGroups };
  agentLookup?: { slug: string; scope: string };
  showTidyConflict?: boolean;
  formatResult?: (json: string) => string;
  notice?: string;
  purge?: keyof typeof purgeMessages;
};
type ManagedForget = { groups: MemoryGroups; user: string; keys: { agent: string; scope: string }; env: string };
type MemorySelection = { project?: string | undefined };
type MemoryOperation =
  | { request: MemoryRequest }
  | { access: LayerAccessCommand }
  | { attachment: LayerAttachmentCommand }
  | { documents: Exclude<MemoryDocumentCommand, MemoryDocumentUpload> };
type MemoryCommand = MemorySelection & (
  | MemoryOperation
  | { layer: string; build: (id: string) => MemoryOperation }
  | { upload: MemoryDocumentUpload }
  | { forget: ManagedForget; confirmed: boolean }
);
type MemoryConnection = Awaited<ReturnType<typeof memoryApiConnection>>;
const environmentsPath = "/v1/memory/environments";
const purgeMessages = {
  forget: "Their memory can no longer be opened. The rest of its history is being removed now.",
  clear: "Its memories can no longer be opened. The rest of their history is being removed now.",
};

function checkEnvironment(name: string, testOnly = false): string {
  if (!isMemoryEnvironmentName(name)) {
    throw new CliError(`Memory environment must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  if (testOnly && name === "production") {
    throw new CliError("Choose a test memory environment. Production is built in.");
  }
  return name;
}

function resolveManagedMemorySelection(scope: string | undefined, env: string | undefined) {
  const branchScope = "branch:";
  const branch = scope?.startsWith(branchScope) ? scope.slice(branchScope.length) : undefined;
  if (scope !== undefined && scope !== "production" && !isMemoryEnvironmentName(branch)) {
    throw new CliError("Use production or branch:<name> for --scope.");
  }
  const environment = env ?? branch ?? "production";
  const expectedScope = environment === "production" ? "production" : `${branchScope}${environment}`;
  if (scope !== undefined && scope !== expectedScope) {
    throw new CliError("--scope must match the selected memory environment.");
  }
  return { env: environment, scope: expectedScope };
}

function checkAgent(agent: string | undefined): string {
  if (agent === undefined || !NAME_PATTERN.test(agent)) throw new CliError("Supply an agent slug with --agent.");
  return agent;
}

function withQuery(path: string, values: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) query.set(name, value);
  }
  return query.size ? `${path}?${query}` : path;
}

function parseGroups(entries: string[], personalTidy: boolean): MemoryGroups {
  const pairs = new Map<string, string>();
  const invalid = () => new CliError("Use one --group name=value per distinct memory group.");
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    const name = entry.slice(0, equals);
    if (equals < 1 || pairs.has(name)) throw invalid();
    pairs.set(name, entry.slice(equals + 1));
  }
  const parsed = memoryGroups.safeParse(Object.fromEntries(pairs));
  if (!parsed.success || parsed.data.org === "default") throw invalid();
  const { agent, scope } = parsed.data;
  if ((agent !== undefined || scope !== undefined) && !(personalTidy && agent && scope)) throw invalid();
  return parsed.data;
}

const listAnswer = selectedCopy.extend({ files: z.array(z.object({ path: z.string() })) });
const openAnswer = z.object({
  user: z.string(),
  spaces: z.array(z.object({ copy: selectedCopy.extend({ user: z.string() }), files: z.array(z.object({ path: z.string() })) })),
});
const invalidCopy = () => new CliError("LittleDB did not confirm the selected memory copy.");

function listResult(json: string, groups: MemoryGroups) {
  const result = listAnswer.safeParse(JSON.parse(json));
  if (!result.success || !groupsAgree(result.data.groups, groups)) throw invalidCopy();
  return json;
}

function openResult(json: string, user: string, groups: MemoryGroups, owner?: { agent: string; scope: string }) {
  const result = openAnswer.safeParse(JSON.parse(json));
  if (!result.success || result.data.user !== user) throw invalidCopy();
  for (const { copy } of result.data.spaces) {
    const { agent, scope, ...values } = copy.groups;
    if (copy.user !== user || !groupsAgree(values, groups) || agent !== owner?.agent || scope !== owner?.scope) throw invalidCopy();
  }
  return json;
}

function forgetResult(json: string) {
  const result = z.object({ files: z.int().nonnegative(), purgePending: z.literal(true).optional() }).safeParse(JSON.parse(json));
  if (!result.success) throw new CliError("LittleDB did not confirm the memory forget.");
  return JSON.stringify(result.data);
}

function checkTidyId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new CliError("Supply a tidy or round ID from LittleDB.");
  return id;
}

function parseMemory(argv: string[]): MemoryCommand | undefined {
  const usage = () => new CliError(argv[0] === "documents"
    ? "Use littledb memory documents --help for document commands."
    : "Use littledb memory --help for memory commands.");
  if (argv.length === 1 && argv[0] === "documents") return;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, tokens: true,
      options: {
        layer: { type: "string" }, q: { type: "string" },
        agent: { type: "string" }, scope: { type: "string" }, project: { type: "string" },
        env: { type: "string" }, branch: { type: "string" }, learn: { type: "string" }, finds: { type: "string" },
        tidy: { type: "string" }, person: { type: "string" }, round: { type: "boolean" },
        own: { type: "boolean" }, "reads-production": { type: "boolean" },
        group: { type: "string", multiple: true }, yes: { type: "boolean" },
        role: { type: "string", multiple: true }, "remove-role": { type: "string", multiple: true },
        "signed-in": { type: "string" }, anyone: { type: "string" }, waiting: { type: "boolean" },
        out: { type: "string" }, summary: { type: "string" }, "memory-path": { type: "string" },
        revision: { type: "string" }, "content-type": { type: "string" }, "no-wait": { type: "boolean" },
        path: { type: "string" }, suggestion: { type: "string" },
        help: { type: "boolean" }, verbose: { type: "boolean" },
      },
    });
  } catch {
    // Node's invalid-argument diagnostics can contain selectors and values.
    throw usage();
  }
  const { values, positionals, tokens } = parsed;
  if (values.help) return;
  const singular = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || ["group", "role", "remove-role"].includes(token.name)) continue;
    if (singular.has(token.name)) throw usage();
    singular.add(token.name);
  }
  const [command, action, ...operands] = positionals;
  const { layer, q, agent, scope, group, yes, project, env, branch } = values;
  const groups = parseGroups(group ?? [], command === "tidy" && !!values.person);
  const groupQuery = JSON.stringify(groups);
  // Validate the whole command locally. Only bind the layer ID once we have its connection.
  const forLayer = (value: string, build: (id: string) => MemoryOperation): MemoryCommand =>
    ({ project, layer: checkLayer(value), build });
  const forPeople = (build: (id?: string) => MemoryRequest): MemoryCommand =>
    layer === undefined ? { project, request: build() }
      : forLayer(layer, id => ({ request: build(id) }));
  const accepts = (flags: readonly string[]) =>
    Object.keys(values).every(flag => ["project", "verbose", ...flags].includes(flag));

  if (command === "roles" && action === undefined && accepts([])) {
    return { project, request: { method: "GET", path: "/v1/memory/roles" } };
  }
  if (command === "layers" && action === "starter" && operands.length === 0 && accepts([])) {
    return { project, request: { method: "POST", path: "/v1/memory/layers/starter" } };
  }
  if (command === "layers" && action === undefined && accepts(["agent"])) {
    return { project, request: { method: "GET", path: agent === undefined ? "/v1/memory/layers" : attachmentsPath(checkAgent(agent)) } };
  }
  if (command === "layer" && action === "publish" && operands.length === 1 && accepts([])) {
    return forLayer(operands[0]!, id => ({ request: { method: "POST", path: `/v1/memory/layers/${id}/publish` } }));
  }
  if (command === "layer" && (action === "attach" || action === "detach") && operands.length === 1 && accepts(["agent"])) {
    const slug = checkAgent(agent);
    return forLayer(operands[0]!, id => ({ attachment: { id, agent: slug, attach: action === "attach" } }));
  }
  if (command === "layer" && action === "access" && operands.length === 1 && accepts([])) {
    return forLayer(operands[0]!, id => ({ access: { id } }));
  }
  if (command === "layer" && action === "set" && operands.length === 1 &&
    accepts(["role", "remove-role", "signed-in", "anyone"])) {
    if (accepts([])) throw usage();
    const edits = accessEdits(values.role ?? [], values["remove-role"] ?? [], values["signed-in"], values.anyone);
    return forLayer(operands[0]!, id => ({ access: { id, edits } }));
  }
  if (command === "layer" && action === "set" && operands.length === 1 && accepts(["learn", "finds"])) {
    const { learn, finds } = values;
    if (learn !== undefined && learn !== "off" && learn !== "daily" && learn !== "weekly") {
      throw new CliError("Use --learn off, --learn daily, or --learn weekly.");
    }
    if (finds !== undefined && finds !== "save" && finds !== "wait") throw new CliError("Use --finds save or --finds wait.");
    return forLayer(operands[0]!, id => ({ request: { method: "PATCH", path: `/v1/memory/layers/${id}`, body: { learn, finds } } }));
  }
  if (command === "layer" && action === "set" && operands.length === 1 && accepts(["tidy"])) {
    const { tidy } = values;
    if (tidy !== "off" && tidy !== "weekly") throw new CliError("Use --tidy off or --tidy weekly.");
    return forLayer(operands[0]!, id => ({ request: { method: "PATCH", path: `/v1/memory/layers/${id}`, body: { tidy } } }));
  }

  if (command === "env") {
    const [name, layerId] = operands;
    if (action === "list" && operands.length === 0 && accepts([])) {
      return { project, request: { method: "GET", path: environmentsPath } };
    }
    if (action === "create" && name !== undefined && operands.length === 1 && accepts([])) {
      return { project, request: { method: "POST", path: environmentsPath, body: { name: checkEnvironment(name, true) } } };
    }
    if (accepts(["agent", "branch"]) &&
      (action === "use" && operands.length === 1 || action === "unassign" && operands.length === 0)) {
      if (!agent || !branch || !NAME_PATTERN.test(agent) || !NAME_PATTERN.test(branch)) {
        throw new CliError("Supply a valid --agent slug and --branch name.");
      }
      const path = `${environmentsPath}/branches/${agent}/${branch}`;
      return { project, request: { method: "PUT", path, body: { env: name === undefined ? null : checkEnvironment(name, true) } } };
    }
    if (action === "layer" && name !== undefined && layerId !== undefined && operands.length === 2 && accepts(["own", "reads-production"])) {
      const own = values.own === true;
      if (own === (values["reads-production"] === true)) throw new CliError("Choose exactly one of --own and --reads-production.");
      const environment = checkEnvironment(name, true);
      return forLayer(layerId, id => ({ request: {
        method: "PUT", path: `${environmentsPath}/${environment}/layers/${id}`, body: { mode: own ? "own" : "reads-production" },
      } }));
    }
    if (action === "clear" && name !== undefined && operands.length === 1 && accepts(["yes"])) {
      const path = `${environmentsPath}/${checkEnvironment(name, true)}/clear`;
      if (yes !== true) throw new CliError("Add --yes to confirm clearing this memory environment.");
      return { project, request: { method: "POST", path, purge: "clear" } };
    }
    throw usage();
  }

  if (env !== undefined) checkEnvironment(env);
  if (command === "documents") {
    const [id, localPath] = operands;
    const { out, summary, revision, "memory-path": memoryPath, "content-type": contentType, "no-wait": noWait = false } = values;
    if (id && localPath && operands.length === 2) {
      if (action === "add" && accepts(["memory-path", "summary", "group", "env", "content-type", "no-wait"])) {
        return { project, upload: { action, id: checkLayer(id), groups, env, summary, localPath, memoryPath, contentType, noWait } };
      }
      if (action === "replace" && accepts(["revision", "env", "content-type", "no-wait"])) {
        if (!memoryFileId.test(id)) throw new CliError("Supply a memory file ID from LittleDB.");
        return { project, upload: { action, id, env, localPath, revision, contentType, noWait } };
      }
    }
    if (!id || operands.length !== 1 || out === "") throw usage();
    if (action === "list" || action === "pull") {
      if (!accepts(action === "pull" ? ["group", "env", "out"] : ["group", "env"])) throw usage();
      const path = (layerId: string) => withQuery(`/v1/memory/spaces/${layerId}/documents`, {
        groups: groupQuery, env,
      });
      if (action === "list") return forLayer(id, layerId => ({ documents: { action, groups, path: path(layerId) } }));
      if (out === undefined) throw usage();
      return forLayer(id, layerId => ({ documents: { action, groups, path: path(layerId), env, out } }));
    }
    if ((action === "show" && accepts(["env"])) || (action === "get" && accepts(["env", "out"]))) {
      if (!memoryFileId.test(id)) throw new CliError("Supply a memory file ID from LittleDB.");
      return { project, documents: action === "show" ? { action, id, env } : { action, id, env, out } };
    }
    throw usage();
  }
  if (command === "changes" && action === undefined && accepts(["waiting", "env"])) {
    const path = withQuery("/v1/memory/changes", { status: "waiting", env });
    return { project, request: { method: "GET", path, formatResult: waitingChanges } };
  }
  if (command === "changes" && action === "document") {
    const [id] = operands;
    const { path, suggestion, out } = values;
    if (!id || operands.length !== 1 || !path || out === "" || !accepts(["path", "suggestion", "out", "env"])) {
      throw new CliError(`Usage: littledb ${reviewDocumentUsage}`);
    }
    if (!/^mchg_[A-Za-z0-9_-]+(?![\s\S])/.test(id)) throw new CliError("Supply a memory change ID from LittleDB.");
    if (suggestion !== undefined && (suggestion.length > 200 || !/^msug_[A-Za-z0-9_-]+(?![\s\S])/.test(suggestion))) {
      throw new CliError("Supply a suggestion ID from the selected memory change.");
    }
    return { project, documents: { action: "review", id, path, suggestion, env, out } };
  }
  if (command === "learn") {
    const [layerId, run] = operands;
    if (!layerId || !accepts([])) throw usage();
    const rounds = (id: string) => `/v1/memory/layers/${id}/rounds`;
    if (action === "list" && operands.length === 1) return forLayer(layerId, id => ({ request: { method: "GET", path: rounds(id) } }));
    if (action === "undo" && run && operands.length === 2) {
      if (!/^[A-Za-z0-9_-]+$/.test(run)) throw new CliError("Supply a run ID from littledb memory learn list <layer>.");
      return forLayer(layerId, id => ({ request: { method: "POST", path: `${rounds(id)}/${run}/undo` } }));
    }
    throw usage();
  }
  if (command === "tidy") {
    const [operand] = operands;
    const { person, round } = values;
    if (action === "list" && operand && operands.length === 1 && accepts(["group", "env"])) {
      return forLayer(operand, id => ({ request: {
        method: "GET", path: withQuery(`/v1/memory/spaces/${id}/tidies`, {
          groups: groupQuery, env,
        }), formatResult: json => tidyList(json, groups),
      } }));
    }
    if ((action === "show" || action === "undo") && operand && operands.length === 1 && accepts(round ? ["round"] : ["env"])) {
      const id = checkTidyId(operand);
      if (action === "show") {
        return { project, request: round
          ? { method: "GET", path: "/v1/memory/layers", formatResult: json => showTidyRound(json, id) }
          : { method: "GET", path: withQuery(`/v1/memory/tidy/${id}`, { env }), formatResult: showTidy } };
      }
      const path = `/v1/memory/tidy/${round ? `rounds/${id}` : id}/undo`;
      const show = round ? "littledb memory tidy show <round> --round for the layer's latest round"
        : "littledb memory tidy show <tidy> in the same environment";
      return { project, request: {
        method: "POST", path: withQuery(path, { env }), formatResult: json => tidyUndoReceipt(json, round === true),
        notice: `Undo counts may be interim. Use ${show} to check progress.`,
      } };
    }
    if (action && operands.length === 0 && accepts(["person", "group", "env"])) {
      if (groups.scope !== undefined) resolveManagedMemorySelection(groups.scope, env ?? "production");
      if (person?.trim() === "") throw new CliError("Use --person <user> to select a person's copy.");
      return forLayer(action, id => ({ request: {
        method: "POST", path: withQuery(`/v1/memory/spaces/${id}/tidy`, { env }),
        body: { groups, user: person }, showTidyConflict: true, formatResult: tidyClaimReceipt,
      } }));
    }
    throw usage();
  }
  if (command === "people" && positionals.length === 1 && accepts(["layer", "q", "env"])) {
    return forPeople(layer => ({ method: "GET", path: withQuery("/v1/memory/people", { layer, q, env }) }));
  }
  if ((command === "pin" || command === "unpin") && action && positionals.length === 2 && accepts(["env"])) {
    if (!/^mfile_[A-Za-z0-9_-]+$/.test(action)) throw new CliError("Supply a memory file ID from LittleDB.");
    const path = withQuery(`/v1/memory/files/${action}/pin`, { env });
    return { project, request: { method: "POST", path, body: { pinned: command === "pin" } } };
  }
  if (command === "list" && action && positionals.length === 2 && accepts(["group", "env"])) {
    return forLayer(action, id => ({ request: {
      method: "GET", path: withQuery(`/v1/memory/spaces/${id}/files`, {
        groups: groupQuery, env,
      }), formatResult: json => listResult(json, groups),
    } }));
  }
  const [user] = operands;
  if (command !== "people" || !user?.trim() || operands.length !== 1) throw usage();
  if (action === "open" && accepts(["group", "layer", "agent", "scope", "env"])) {
    const request = { method: "POST", path: "/v1/memory/people/open", open: { user, groups } };
    if (agent === undefined && scope === undefined) {
      return forPeople(layer => ({ ...request, body: { user, groups, layer, env } }));
    }
    if (!agent) throw new CliError("Supply --agent for managed People Open.");
    const managed = resolveManagedMemorySelection(scope, env);
    // Public IDs use the agt_ prefix. Preserve the direct route for existing ID callers.
    const agentLookup = !agent.startsWith("agt_") && NAME_PATTERN.test(agent)
      ? { slug: agent, scope: managed.scope }
      : undefined;
    return forPeople(layer => ({
      ...request, body: { user, groups, layer, keys: { agent, scope: managed.scope }, env: managed.env },
      ...(agentLookup === undefined ? {} : { agentLookup }),
    }));
  }
  if (action === "forget" && accepts(["group", "agent", "scope", "yes", "env"])) {
    if (agent !== undefined) {
      if (!NAME_PATTERN.test(agent)) throw new CliError("Supply a managed agent slug with --agent.");
      const managed = resolveManagedMemorySelection(scope, env);
      if (user.length > 256 || /[\p{Cc}/]/u.test(user) || Object.values(groups).some(value => value.includes("/"))) {
        throw new CliError("Supply a valid person ID and memory groups.");
      }
      return {
        project, confirmed: yes === true,
        forget: { groups, user, keys: { agent, scope: managed.scope }, env: managed.env },
      };
    }
    if (scope !== undefined) throw new CliError("Supply --agent when using --scope.");
    if (yes !== true) throw new CliError("Add --yes to confirm forgetting this person's memory.");
    if (env !== undefined) {
      return { project, request: {
        method: "POST", path: "/v1/memory/people/forget", body: { groups, user, env }, purge: "forget",
      } };
    }
    return { project, request: { method: "DELETE", path: withQuery("/v1/memory/person", { user, groups: groupQuery }), purge: "forget" } };
  }
  throw usage();
}

async function resolveMemoryAgentId(connection: MemoryConnection, slug: string): Promise<string> {
  const url = apiUrl(connection.url, `/v1/agents/${slug}`);
  const json = await requestApi(connection, "GET", url);
  const agent = json === undefined ? undefined : (JSON.parse(json) as { agent?: { name?: unknown; id?: unknown } } | null)?.agent;
  if (agent?.name !== slug || typeof agent.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(agent.id)) {
    throw new CliError("Could not resolve the managed agent in the selected project.");
  }
  return agent.id;
}

function reportPendingPurge(json: string, purge: keyof typeof purgeMessages, notice: (line: string) => void) {
  const result = JSON.parse(json) as MemoryPurgeStatus | null;
  if (result?.purgePending === true) notice(purgeMessages[purge]);
}

export async function runMemory(argv: string[], write: (line: string) => void, notice: (line: string) => void) {
  const parsed = parseMemory(argv);
  if (!parsed) {
    if (argv[0] === "changes" && argv[1] === "document") return write([
      `littledb ${reviewDocumentUsage}`,
      "Set LITTLEDB_SESSION_TOKEN to a signed-in person's session with permission to decide the waiting change.",
      "The CLI checks the original's size. Waiting edit metadata has no SHA-256, so the hash is not checked.",
    ].join("\n"));
    if (argv[0] === "documents") return write([
      ...memoryDocumentUsage.map(line => `littledb ${line}`),
      "",
      layerHelp,
      "Shared copies only. Repeat --group name=value for each group that selects the copy. Production is the default.",
      "Use a credential with project read access to the layer. Admins-only layer opens are audited.",
      "List and show print metadata. Get and pull save originals to disk using short-lived tickets.",
      "Get uses the memory file ID and original extension by default. Pull needs a new folder and writes manifest.json.",
      "A denied request, expired ticket, or changed original stops the command. Rerun to read current metadata.",
      "Add and replace require a saved terminal sign-in, project write access and browser approval for each file.",
      "Use --no-wait to upload immediately if approved, or print the approval link and exit if pending.",
      "Add uses the web app's default memory path. Rate sheet.pdf becomes rate-sheet.md. Use --memory-path to choose a different path.",
      "Replace requests the current revision unless you supply --revision. Repeating an interrupted upload returns the earlier result if it was saved.",
    ].join("\n"));
    return write([
      ...memoryUsage.map(line => `littledb ${line}`),
      `littledb ${memoryApprovalUsage}`,
      "",
      layerHelp,
      "Memory environment names match [a-z0-9][a-z0-9._-]{0,62}. Production is the default.",
      "Environment changes require project admin access. Unassign restores the branch default.",
      "Use none, read, suggest or write. Personal layers cannot accept suggestions.",
      "Project admins can edit access rows and create Personal, Team and Company drafts with layers starter.",
      "A chat uses a layer once it is published and attached to the chat's agent. Both need project admin access.",
      "Use memory roles for names seen in production and memory changes for waiting items. Decide them in Memory → Review.",
      "Setting --learn or --finds on a shared layer, and learn undo, require project admin access.",
      "Finds wait for approval unless you set --finds save. Then learning also corrects and removes wrong memories. Undo the newest run first.",
      "Tidy settings, manual tidy and undo require project admin access. Repeat --group name=value for each group that selects the copy.",
      "Tidy list is for shared copies. Use --round for production round IDs. Show can read the latest round of each layer.",
      "For scoped app-memory Forget, use a signed-in project admin session.",
      "For managed People Open and Forget, --env <name> selects the environment and --scope branch:<name> is the older spelling.",
      "Managed Forget requires --yes. Run without --yes to preview the target.",
      "Use an organization management key with manage scope, or a signed-in admin session.",
    ].join("\n"));
  }
  if ("forget" in parsed) {
    const { forget, project } = parsed;
    if (!parsed.confirmed) {
      const selectedProject = project ?? (process.env.LITTLEDB_PROJECT || (await memoryApiConnection(undefined).catch(() => undefined))?.project);
      const target = { project: selectedProject ?? "(select a project)", user: forget.user, agent: forget.keys.agent, scope: forget.keys.scope, groups: forget.groups, env: forget.env };
      return write(`Would forget managed personal memory for ${JSON.stringify(target)}. Add --yes to confirm.`);
    }
    const connection = await memoryApiConnection(project);
    if (connection.key.startsWith("ldb_")) throw new CliError("Managed Forget needs an organization management key with manage scope or a signed-in admin session.");
    const agentId = await resolveMemoryAgentId(connection, forget.keys.agent);
    const target = apiUrl(connection.url, "/v1/memory/people/forget");
    const json = await requestApi(connection, "POST", target, JSON.stringify({ ...forget, keys: { ...forget.keys, agent: agentId } }));
    if (json === undefined) throw new CliError("LittleDB API returned no memory response.");
    const receipt = forgetResult(json);
    write("This managed memory forget is recorded in the audit log.");
    write(receipt);
    return reportPendingPurge(json, "forget", notice);
  }
  const { project } = parsed;
  if ("upload" in parsed) {
    const saved = await uploadDocument(await savedApiConnection(project, { approval: true }), parsed.upload, notice);
    if (saved) write(JSON.stringify(saved));
    return;
  }
  const connection = await memoryApiConnection(project);
  const operation = "layer" in parsed ? parsed.build(await resolveLayer(connection, parsed.layer)) : parsed;
  if ("documents" in operation) return runMemoryDocuments(connection, operation.documents, write);
  if ("access" in operation) return write(await layerAccess(connection, operation.access, notice));
  if ("attachment" in operation) return write(await changeLayerAttachment(connection, operation.attachment, notice));
  const { request } = operation;
  const target = apiUrl(connection.url, request.path);
  const body = request.agentLookup === undefined ? request.body : {
    ...request.body,
    keys: { agent: await resolveMemoryAgentId(connection, request.agentLookup.slug), scope: request.agentLookup.scope },
  };
  const json = await requestApi(connection, request.method, target, body === undefined ? undefined : JSON.stringify(body), {
    showTidyConflict: request.showTidyConflict ?? false,
  });
  if (json === undefined) throw new CliError("LittleDB API returned no memory response.");
  const output = request.open ? openResult(json, request.open.user, request.open.groups, (body as { keys?: ManagedForget["keys"] }).keys)
    : request.purge === "forget" ? forgetResult(json)
    : request.formatResult ? request.formatResult(json) : json;
  if (request.open) write("This memory open is recorded in the audit log.");
  write(output);
  if (request.purge) reportPendingPurge(json, request.purge, notice);
  if (request.notice) notice(request.notice);
}
