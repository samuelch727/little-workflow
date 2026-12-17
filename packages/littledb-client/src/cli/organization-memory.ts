import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, savedOrgApiConnection } from "./auth.js";
import { commandHint } from "./messages.js";
import { cliFetch } from "./network.js";

const readActions = { list: "[--removed] [--json]", show: "<memory-id> [--json]" };
const personalActions = { ...readActions, edit: "<memory-id> --file <path|->", remove: "<memory-id>", pause: "", resume: "" };
const sharedActions = {
  ...readActions, requests: "[--json]", add: "--file <path|->", edit: personalActions.edit, remove: personalActions.remove,
  pin: "<memory-id>", unpin: "<memory-id>", history: "<memory-id> [--json]", restore: "<memory-id> <revision-id>",
};

export const organizationMemoryUsage = [
  "org memory <list|show|add|edit|remove|pin|unpin|history|restore> [--project <slug>]",
  "org memory requests [--json]",
  "me memory <list|show|edit|remove|pause|resume>",
];

type Part = { kind: "personal" | "general" } | { kind: "project"; projectId: string };
type Connection = Awaited<ReturnType<typeof savedOrgApiConnection>>;
const base = "/api/org/memory";
const projectSlug = /^[a-z0-9][a-z0-9-]{0,62}$/;
const id = z.string().regex(/^[A-Za-z0-9]{1,128}$/);
const summary = z.object({
  id, partId: id, title: z.string(), pinned: z.boolean(), removed: z.boolean(),
  revisionId: id.nullable(), updatedAt: z.number(), author: z.unknown().optional(),
});
const detail = summary.extend({ text: z.string() });
const revision = z.object({
  id, title: z.string(), text: z.string(), pinned: z.boolean(), removed: z.boolean(),
  at: z.number(), restoredFrom: id.nullable(), author: z.unknown(), requester: z.unknown().optional(),
});
const projects = z.object({ projects: z.array(z.object({ id: z.string().min(1).max(200), slug: z.string() })) });
const invalidResponse = () => new CliError("LittleDB returned an invalid organization memory response.");

function parseMemoryArgs(scope: "org" | "me", argv: string[]) {
  const [action, ...args] = argv;
  const commands = scope === "me" ? personalActions : sharedActions;
  const usage = Object.entries(commands).map(([name, options]) => {
    const command = [scope, "memory", name, options, scope === "org" && name !== "requests" && "[--project <slug>]"];
    return commandHint(command.filter(Boolean).join(" "));
  }).join("\n") + (scope === "me"
    ? "\nUse your browser-approved terminal sign-in. Terminal sign-in is currently available to organization owners and admins."
    : "\nThe general part is selected by default. Use --project to select a project's part.");
  if (!action || action === "--help" || action === "help") return { usage } as const;
  if (!Object.hasOwn(commands, action)) throw new CliError(usage);

  const read = action === "requests" || action === "list" || action === "show" || action === "history";
  const writeFile = action === "add" || action === "edit";
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: {
        project: { type: "string", multiple: true },
        json: { type: "boolean" },
        removed: { type: "boolean" },
        file: { type: "string", multiple: true },
        help: { type: "boolean" },
        verbose: { type: "boolean" },
      },
    });
  } catch {
    // The parser's errors can include raw arguments.
    throw new CliError(usage);
  }
  const { positionals, values } = parsed;
  if (values.help) return { usage } as const;
  const [memoryId, revisionId] = positionals;
  const expected = action === "restore" ? 2 : ["list", "requests", "add", "pause", "resume"].includes(action) ? 0 : 1;
  if (positionals.length !== expected || positionals.some(value => !id.safeParse(value).success) ||
    ((scope === "me" || action === "requests") && values.project) || (!read && values.json) ||
    (action !== "list" && values.removed) || (!writeFile && values.file)) {
    throw new CliError(usage);
  }
  if (values.project && (values.project.length !== 1 || !projectSlug.test(values.project[0]!))) {
    throw new CliError("Choose one valid project slug with --project <slug>.");
  }
  if (writeFile && (values.file?.length !== 1 || !values.file[0])) {
    throw new CliError("Provide one UTF-8 memory file with --file <path|->.");
  }
  return { action, memoryId, revisionId, project: values.project?.[0], file: values.file?.[0], json: values.json, removed: values.removed };
}

// Match the cell's MEMORY_FILE_MAX_BYTES and SUMMARY_CHARS limits.
const maxBytes = 256 * 1024;
const maxTitle = 600;

async function readText(input: AsyncIterable<Buffer | string>) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxBytes) throw new CliError("A memory file can be at most 256 KiB.");
    chunks.push(data);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new CliError("Memory files must be UTF-8 text.");
  }
}

async function readMemoryFile(path: string) {
  if (path === "-") {
    if (process.stdin.isTTY) throw new CliError("Pipe memory text to the command when using --file -.");
    return readText(process.stdin);
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new CliError("Choose a regular memory file.");
    return await readText(file.createReadStream({ autoClose: false, end: maxBytes }));
  } finally {
    await file.close();
  }
}

async function readSave(path: string) {
  let content: string;
  try {
    content = await readMemoryFile(path);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the memory file.");
  }
  const newline = content.indexOf("\n");
  const title = (newline === -1 ? content : content.slice(0, newline)).trim();
  if (!title || title.length > maxTitle || /[\r\u2028\u2029]/u.test(title)) {
    throw new CliError("The first line must be a title of 1 to 600 characters.");
  }
  const text = newline === -1 ? "" : content.slice(newline + 1);
  return { title, text };
}

async function memoryRequest<T extends z.ZodType>(
  connection: Connection, path: string, schema: T, body?: unknown,
): Promise<z.infer<T>> {
  let response: Response;
  try {
    response = await cliFetch(connection.url + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${connection.key}`,
        ...(connection.organization ? { "x-littledb-org": connection.organization } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    // Transport failures can carry arbitrary causes, even with --verbose.
    throw new CliError("Could not reach LittleDB for organization memory.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const status = response.status;
    const hint = status === 401 || status === 403
      ? " Check your terminal sign-in and organization permissions."
      : status === 404 ? " Check that memory is enabled and the selected part or ID exists."
      : status >= 300 && status < 400 ? " Redirects are disabled." : "";
    throw new CliError(`LittleDB returned HTTP ${status}.${hint}`);
  }
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw invalidResponse();
  return result.data;
}

async function selectPart(connection: Connection, scope: "org" | "me", slug: string | undefined): Promise<Part> {
  if (scope === "me") return { kind: "personal" };
  if (slug === undefined) return { kind: "general" };
  const { projects: rows } = await memoryRequest(connection, "/api/org/projects", projects);
  const project = rows.find(row => row.slug === slug);
  if (!project) throw new CliError("Project not found in the saved organization.");
  return { kind: "project", projectId: project.id };
}

function listQuery(part: Part, removed: boolean | undefined) {
  const query = new URLSearchParams({ part: part.kind, limit: "50" });
  if (part.kind === "project") query.set("projectId", part.projectId);
  if (removed) query.set("removed", "true");
  return query;
}

async function* memoryPages<T extends z.ZodType>(
  connection: Connection, path: string, item: T, query = new URLSearchParams(),
): AsyncGenerator<z.infer<T>[]> {
  const schema = z.object({ items: z.array(item), nextCursor: z.string().min(1).max(2000).nullable() });
  const params = new URLSearchParams(query);
  const seen = new Set<string>();
  for (;;) {
    const page = await memoryRequest(connection, params.size ? `${path}?${params}` : path, schema);
    yield page.items;
    if (page.nextCursor === null) return;
    if (seen.has(page.nextCursor)) throw invalidResponse();
    seen.add(page.nextCursor);
    params.set("cursor", page.nextCursor);
  }
}

async function requireInPart(connection: Connection, part: Part, memoryId: string, includeRemoved: boolean) {
  // The ID-only routes authorize the caller but do not accept a part selector.
  for (const removed of includeRemoved ? [false, true] : [false]) {
    for await (const items of memoryPages(connection, base, summary, listQuery(part, removed))) {
      const found = items.find(item => item.id === memoryId);
      if (found) return found;
    }
  }
  throw new CliError("Memory not found in the selected part.");
}

// Preserve exact values in JSON and keep terminal controls and bidi overrides inert.
const terminalControls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;
function renderJson(value: unknown) {
  return JSON.stringify(value, null, 2).replace(terminalControls,
    character => character.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

export async function runOrganizationMemory(scope: "org" | "me", argv: string[], write: (line: string) => void) {
  const args = parseMemoryArgs(scope, argv);
  if ("usage" in args) return write(args.usage);
  const connection = await savedOrgApiConnection();
  const { action, memoryId, revisionId } = args;
  if (action === "requests") {
    const request = z.object({
      id, sourceProjectId: z.string(), partId: id, part: z.enum(["general", "project"]),
      projectId: z.string().nullable(), requestedAt: z.number(), baseRevisionId: id.nullable(),
      requester: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("ask"), userId: z.string(), sessionId: z.string(), cardId: id }),
        z.object({ kind: z.literal("reviewer"), reviewId: z.string() }),
      ]),
      change: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("save"), title: z.string(), text: z.string(), memoryId: id.optional(), pinned: z.boolean().optional() }),
        z.object({ kind: z.literal("remove"), memoryId: id }),
      ]),
    });
    const items: z.infer<typeof request>[] = [];
    for await (const page of memoryPages(connection, "/v1/org/memory/requests", request)) items.push(...page);
    return write(args.json ? renderJson({ items }) : items.map(item =>
      [item.id, item.part, item.change.kind, item.change.kind === "save" ? item.change.title : item.change.memoryId]
        .map(field => field.replace(/[\r\n\t]/g, " ").replace(terminalControls, "")).join("\t")).join("\n") || "No waiting requests.");
  }
  if (action === "pause" || action === "resume") {
    const { paused } = await memoryRequest(connection, base + "/pause", z.object({ paused: z.boolean() }), { paused: action === "pause" });
    return write(paused ? "Personal memory paused." : "Personal memory resumed.");
  }

  const save = args.file === undefined ? undefined : await readSave(args.file);
  const part = await selectPart(connection, scope, args.project);
  const path = base + "/" + memoryId;
  switch (action) {
    case "list": {
      const items: z.infer<typeof summary>[] = [];
      for await (const page of memoryPages(connection, base, summary, listQuery(part, args.removed))) items.push(...page);
      return write(args.json ? renderJson({ items }) : items.map(item =>
        `${item.id}\t${item.pinned ? "[pinned] " : ""}${item.title.replace(terminalControls, "")}`).join("\n") || "No memories.");
    }
    case "show": {
      const selected = await requireInPart(connection, part, memoryId!, true);
      const memory = await memoryRequest(connection, path, detail);
      if (memory.id !== memoryId || memory.partId !== selected.partId) throw invalidResponse();
      return write(args.json ? renderJson(memory) : `${memory.title}\n${memory.text}`.replace(terminalControls, ""));
    }
    case "history": {
      await requireInPart(connection, part, memoryId!, true);
      const items: z.infer<typeof revision>[] = [];
      for await (const page of memoryPages(connection, path + "/history", revision)) items.push(...page);
      return write(args.json ? renderJson({ items }) : items.map(item =>
        `${item.id}\t${item.at}\t${item.removed ? "[removed] " : item.pinned ? "[pinned] " : ""}${item.title.replace(terminalControls, "")}`).join("\n") || "No revisions.");
    }
    case "add":
    case "edit":
    case "remove": {
      const change = action === "remove" ? { kind: "remove", memoryId } : { kind: "save", ...save!, memoryId };
      const memory = await memoryRequest(connection, base, summary, { part, change });
      return write(action === "remove" ? `Removed ${memory.id}.` : `Saved ${memory.id}.`);
    }
    case "pin":
    case "unpin": {
      await requireInPart(connection, part, memoryId!, false);
      await memoryRequest(connection, path + "/pin", summary, { pinned: action === "pin" });
      return write(action === "pin" ? `Pinned ${memoryId}.` : `Unpinned ${memoryId}.`);
    }
    case "restore": {
      await requireInPart(connection, part, memoryId!, true);
      await memoryRequest(connection, path + "/restore", summary, { revisionId });
      return write(`Restored ${memoryId} from revision ${revisionId}.`);
    }
  }
}
