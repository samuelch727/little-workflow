import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { apiUrl, requestApi, SubjectNotFoundError } from "./api.js";
import { CliError, safeMessage, savedApiConnection, savedOrgApiConnection } from "./auth.js";
import { commandHint } from "./messages.js";

const usage = {
  inbox: [
    "inbox [list] [--tab needs|updates|done] [--scope mine|all] [--limit N] [--cursor C]",
    "inbox counts [--scope mine|all]",
    "inbox read|unread|archive|restore <item> ...",
    "inbox read-all --tab needs|updates|done [--scope mine|all]",
  ],
  views: [
    "views [list]",
    "views create <name> [--filters <json>] [--shared]",
    "views update <view> [--name <name>] [--filters <json>] [--shared|--private] [--position N]",
    "views remove <view>",
    "views issues [<view>] [--owner me|none|<id>] [--for reviewer|memory_check|person] [--q <text>] [--limit N] [--cursor C]",
    "views counts [--project <slug>]",
  ],
  ask: [
    'ask [send] [<session>] "<message>" [--no-wait]',
    "ask list [--q <title>] [--limit N]",
    "ask create [--title <title>] [--mode ask|plan]",
    "ask show|stream|stop|seen|remove|ratings <session>",
    "ask update <session> [--title <title>] [--mode ask|plan]",
    "ask rate <session> <seq> up|down",
  ],
};
type Group = keyof typeof usage;
export const personalUsage = Object.values(usage).flat();
const stringFlag = { type: "string", multiple: true } as const;
const booleanFlag = { type: "boolean", multiple: true } as const;

function parse(group: Group, args: string[]) {
  const help = usage[group].map(line => commandHint(line)).join("\n") +
    "\nUse a saved terminal sign-in. All commands accept --json." +
    (group === "ask" ? " All Ask commands accept --project <slug>. A failed turn says why when LittleDB gives a reason (session.error in --json)." : "");
  const invalid = () => new CliError(help);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      help: booleanFlag, verbose: booleanFlag, json: booleanFlag, shared: booleanFlag, private: booleanFlag,
      "no-wait": booleanFlag, project: stringFlag, tab: stringFlag, scope: stringFlag, limit: stringFlag,
      cursor: stringFlag, filters: stringFlag, name: stringFlag, position: stringFlag, owner: stringFlag, for: stringFlag,
      q: stringFlag, title: stringFlag, mode: stringFlag,
    } });
  } catch {
    throw invalid(); // Parser diagnostics may contain a message or a credential.
  }
  const { values, positionals } = parsed;
  const options: Record<string, string | boolean> = {};
  for (const [key, entries] of Object.entries(values)) {
    if (entries.length !== 1) throw invalid();
    if (!["help", "json", "verbose"].includes(key)) options[key] = entries[0]!;
  }
  function flags<T extends z.ZodRawShape>(shape: T) {
    const result = z.strictObject(shape).safeParse(options);
    if (!result.success) throw invalid();
    return result.data;
  }
  function requireArgs<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
    const result = schema.safeParse(input);
    if (!result.success) throw invalid();
    return result.data;
  }
  return { help: values.help || positionals[0] === "help" ? help : undefined, json: !!values.json,
    args: positionals, flags, requireArgs, invalid };
}
type Args = ReturnType<typeof parse>;
type Connection = { url: string; key: string; project?: string };
const write = (s: string) => process.stdout.write(safeMessage(s).replace(/[\u0080-\u009f]/g, ""));
const line = (s: string) => { write(s + "\n"); };
const print = (json: boolean, value: unknown, lines: string[]) =>
  line(json ? JSON.stringify(value, null, 2) : lines.join("\n") || "No results.");
const query = (values: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) if (value !== undefined) params.set(name, String(value));
  return params.size ? "?" + params : "";
};
const more = (cursor: string | null) => cursor ? ["Next page  --cursor " + cursor] : [];
const integer = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
const limit = integer(1, 100).optional();
const project = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional();
const ok = z.object({ ok: z.literal(true) });

async function request<T extends z.ZodType>(connection: Connection, schema: T, method: string, path: string, body?: unknown): Promise<z.output<T>> {
  const raw = await requestApi(connection, method, apiUrl(connection.url, path), JSON.stringify(body), { usingSavedLogin: true });
  if (raw?.includes(connection.key)) throw new CliError("LittleDB returned an unexpected credential in its response.");
  const result = schema.safeParse(raw && JSON.parse(raw));
  if (!result.success) throw new CliError("LittleDB returned an unexpected response.");
  return result.data;
}

const tab = z.enum(["needs", "updates", "done"]);
const scope = z.enum(["mine", "all"]).optional();
const counts = z.object({ needs: z.number(), updates: z.number(), done: z.number() });
const projectRow = z.object({ id: z.string(), slug: z.string(), name: z.string() });
const inboxPage = z.object({
  items: z.array(z.object({
    id: z.string(), title: z.string(), detail: z.string(), project: projectRow.nullable(), kind: z.string(),
    at: z.string(), tab, read: z.boolean(), archived: z.boolean(),
    target: z.object({ type: z.string(), id: z.string(), number: z.number().optional() }),
  })),
  counts, nextCursor: z.string().nullable(),
});
const badges = (c: z.infer<typeof counts>) => `Needs ${c.needs}  Unread updates ${c.updates}  Done ${c.done}`;

async function inbox({ args: [action = "list", ...ids], json, flags, requireArgs, invalid }: Args) {
  const base = "/v1/org/inbox";
  if (["read", "unread", "archive", "restore"].includes(action)) {
    flags({});
    requireArgs(z.array(z.string().max(300).regex(/^[a-z_]+:[A-Za-z0-9_:.-]+$/)).min(1).max(200), ids);
    const change = action === "read" || action === "unread" ? { read: action === "read" } : { archived: action === "archive" };
    const result = await request(await savedOrgApiConnection(), ok, "POST", base + "/state", { ids, ...change });
    return print(json, result, ["Inbox updated."]);
  }
  if (ids.length) throw invalid();
  if (action === "read-all") {
    const input = flags({ tab, scope });
    const result = await request(await savedOrgApiConnection(), z.object({ updated: z.number() }), "POST", base + "/read-all",
      { ...input, scope: input.scope ?? "mine" });
    return print(json, result, [`Marked ${result.updated} read.`]);
  }
  if (action === "counts") {
    const path = base + "/counts" + query(flags({ scope }));
    const result = await request(await savedOrgApiConnection(), z.object({ counts }), "GET", path);
    return print(json, result, [badges(result.counts)]);
  }
  if (action !== "list") throw invalid();
  const path = base + query(flags({ scope, tab: tab.optional(), limit, cursor: z.string().min(1).max(500).optional() }));
  const page = await request(await savedOrgApiConnection(), inboxPage, "GET", path);
  print(json, page, [badges(page.counts), ...page.items.map(i =>
    `${i.read ? " " : "*"} ${i.id}  ${i.project?.slug ?? ""}  ${i.title}  ${i.detail}`), ...more(page.nextCursor)]);
}

const viewId = z.string().regex(/^view_[A-Za-z0-9_-]{1,150}$/);
const viewName = z.string().trim().min(1).max(80);
const filters = z.strictObject({
  projects: z.array(z.string().min(1).max(200)).max(50).optional(),
  subjects: z.array(z.string().min(1).max(400)).max(100).optional(),
  state: z.array(z.enum(["open", "fixing", "shipped", "verified", "regressed", "closed"])).max(6).optional(),
  severity: z.array(z.enum(["high", "medium", "low"])).max(3).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  q: z.string().max(200).optional(), owner: z.string().min(1).max(200).optional(),
  sort: z.enum(["recent", "runs", "users", "severity"]).optional(),
});
const view = z.object({
  id: viewId, name: z.string(), filters, shared: z.boolean(), mine: z.boolean(), can_edit: z.boolean(),
  position: z.number(), created_at: z.string(), updated_at: z.string(),
});
const viewLine = (v: z.infer<typeof view>) => `${v.id}  ${v.name}  ${v.shared ? "shared" : "private"}  ${JSON.stringify(v.filters)}`;
const projectCounts = projectRow.extend({ counts: z.object({
  agents: z.number(), workflows: z.number(), activeIssues: z.number(), waiting: z.number(), liveTrials: z.number(),
}) });
const issues = z.object({
  issues: z.array(z.object({ id: z.string(), number: z.number(), project: projectRow, title: z.string(),
    severity: z.string(), state: z.string(), tags: z.array(z.string()), runs: z.number(), users: z.number(),
    // Who works on it next. An older LittleDB leaves it out.
    for: z.string().optional() })),
  nextCursor: z.string().nullable(), counts: z.record(z.string(), z.number()).optional(),
});

async function views({ args: [action = "list", arg, ...extra], json, flags, requireArgs, invalid }: Args) {
  const base = "/v1/org/views";
  if (extra.length) throw invalid();
  if (action === "list" && arg === undefined) {
    flags({});
    const result = await request(await savedOrgApiConnection(), z.object({ views: z.array(view) }), "GET", base);
    return print(json, result, result.views.map(viewLine));
  }
  if (action === "counts" && arg === undefined) {
    const { project: slug } = flags({ project });
    const connection = slug ? await savedApiConnection(slug) : await savedOrgApiConnection();
    const result = await request(connection, z.object({ projects: z.array(projectCounts) }), "GET",
      (slug ? "/v1/views" : base) + "/project-counts");
    return print(json, result, result.projects.map(({ slug, counts: c }) =>
      `${slug}  ${c.agents} agents  ${c.workflows} workflows  ${c.activeIssues} active issues  ${c.waiting} waiting  ${c.liveTrials} live trials`));
  }
  if (action === "issues") {
    const opts = flags({ limit, q: z.string().max(200).optional(), owner: z.string().min(1).max(200).optional(),
      for: z.enum(["reviewer", "memory_check", "person"]).optional(), cursor: z.string().min(1).max(1000).optional() });
    const path = "/v1/org/issues" + query({ view: requireArgs(viewId.optional(), arg), ...opts });
    const page = await request(await savedOrgApiConnection(), issues, "GET", path);
    return print(json, page, [...page.issues.map(i => `${i.project.slug} #${i.number}  ${i.state}  ${i.severity}  ${i.title}` +
      (i.for === "person" ? "  for a person" : i.for === "memory_check" ? "  for the memory check" : "")), ...more(page.nextCursor)]);
  }
  if (action === "remove") {
    flags({});
    const path = base + "/" + requireArgs(viewId, arg);
    return print(json, await request(await savedOrgApiConnection(), ok, "DELETE", path), ["View removed."]);
  }
  if (action !== "create" && action !== "update") throw invalid();
  const create = action === "create";
  const opts = flags({ filters: z.string().optional(), shared: z.boolean().optional(), private: z.boolean().optional(),
    name: viewName.optional(), position: integer(0, 10000).optional() });
  if ((opts.shared && opts.private) || (create && (opts.name || opts.private || opts.position !== undefined))) throw invalid();
  const body: Record<string, unknown> = {};
  if (opts.filters !== undefined) {
    try { body.filters = filters.parse(JSON.parse(opts.filters)); } catch { throw invalid(); }
  } else if (create) body.filters = {};
  if (opts.shared || opts.private) body.shared = !!opts.shared;
  if (opts.position !== undefined) body.position = opts.position;
  if (create || opts.name) body.name = create ? requireArgs(viewName, arg) : opts.name;
  if (!Object.keys(body).length) throw invalid();
  const path = create ? base : base + "/" + requireArgs(viewId, arg);
  const result = await request(await savedOrgApiConnection(), z.object({ view }), create ? "POST" : "PATCH", path, body);
  print(json, result, [viewLine(result.view)]);
}

const sessionId = z.string().regex(/^chat_[A-Za-z0-9_-]{1,150}$/);
const mode = z.enum(["ask", "plan"]);
const session = z.object({
  id: sessionId, title: z.string(), status: z.string(), mode, unread: z.boolean(), waiting: z.number(),
  createdAt: z.string(), updatedAt: z.string(), model: z.string().nullable(), costUsd: z.number(),
});
const conversation = z.object({
  session: session.extend({ stopRequested: z.boolean(), rev: z.number(), projectId: z.string(), error: z.string().nullish() }),
  queued: z.array(z.object({ text: z.string(), at: z.string() })),
  items: z.array(z.object({ kind: z.enum(["assistant", "user"]), text: z.string(), at: z.string(), seq: z.number().optional(), cut: z.boolean().optional() })),
});
const snapshot = z.object({
  status: z.string(), stopRequested: z.boolean(), staleAt: z.string().nullable(), rev: z.number(),
  live: z.object({ step: z.number(), seq: z.number(), text: z.string(), startedAt: z.string() }).nullable(),
});
const thumbs = z.enum(["up", "down"]);
const rating = z.object({ seq: z.number(), thumbs: thumbs.nullable() });
const thumbLine = (r: z.infer<typeof rating>) => `Reply ${r.seq}  ${r.thumbs ?? "cleared"}`;
const sessionLine = (s: z.infer<typeof session>) => `${s.id}  ${s.mode}  ${s.status}  ${s.title}`;
const sessions = "/v1/assistant/sessions";
type Conversation = z.infer<typeof conversation> & { waiting?: unknown };

// The stream is a sequence of whole frames. Its seq orders frames within a step,
// whereas a finished reply's seq identifies the message for ratings.
async function follow(
  connection: Connection, initial: Conversation, json: boolean,
  {
    refresh = (path: string) => request(connection, conversation, "GET", path),
    printJson = (view: Conversation) => line(JSON.stringify(view, null, 2)),
    finish = (view: Conversation) => { if (view.session.status === "waiting") line("A response is needed in the LittleDB app."); },
  } = {},
) {
  const path = sessions + "/" + initial.session.id;
  if (!json) line(initial.session.id);
  let current = initial;
  let rev = initial.session.rev;
  let step = "";
  let seq = -1;
  let printed = "";
  const show = (text: string) => {
    if (json || !text) return;
    if (!text.startsWith(printed)) line("");
    write(text.startsWith(printed) ? text.slice(printed.length) : text);
    printed = text;
  };
  while (current.session.status === "running") {
    const frame = await request(connection, snapshot, "GET", path + "/stream");
    if (frame.rev >= rev) {
      rev = frame.rev;
      if (frame.status !== "running" || (frame.staleAt && Date.parse(frame.staleAt) <= Date.now())) {
        current = await refresh(path);
        if (current.session.status !== "running") break;
        rev = current.session.rev;
      } else if (frame.live) {
        const key = frame.live.step + "/" + frame.live.startedAt;
        if (key !== step) {
          if (printed) line("");
          step = key;
          printed = "";
          seq = -1;
        }
        if (frame.live.seq > seq) {
          seq = frame.live.seq;
          show(frame.live.text);
        }
      }
    }
    await sleep(600);
  }
  if (json) printJson(current);
  else {
    const answer = current.items.at(-1);
    const previous = initial.items.at(-1);
    // A stopped or failed turn can leave the preceding reply as the newest item.
    const fresh = initial === current || answer?.seq !== previous?.seq || answer?.at !== previous?.at;
    if (fresh && answer?.kind === "assistant") {
      const blocks = answer.seq === undefined ? [answer] : current.items.filter(item => item.seq === answer.seq);
      show(blocks.map(item => item.text).join("\n"));
    }
    if (printed) line("");
    if (current.session.status !== "waiting" && fresh && answer?.seq !== undefined) line(`Reply ${answer.seq}`);
  }
  if (current.session.status === "failed") {
    // LittleDB chooses which reasons a terminal may read, so the CLI shows them as they come.
    const reason = current.session.error?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
    throw new CliError(reason ? `The Ask turn failed: ${reason}` : "The Ask turn failed. Check the conversation in LittleDB.");
  }
  if (!json) finish(current);
}

// A fix returns the whole conversation in JSON, including new fields such as waiting cards.
// Validate the same view as Ask without stripping fields from the server's answer.
const fixConversation = z.custom<Conversation & { session: { url?: unknown } }>(
  value => conversation.safeParse(value).success,
);

function fixPrompt({ session, waiting }: Conversation) {
  if (session.status !== "waiting") return "Continue here";
  return Array.isArray(waiting) && waiting.some(card => card?.tool === "start_fix")
    ? "Mark the replies and start the fix" : "Answer it here";
}

function fixLink(origin: string, url: unknown) {
  const target = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
  if (!target || target.origin !== origin || target.username || target.password ||
      target.href !== url || !target.href.startsWith(origin + "/")) {
    throw new CliError("Could not verify the fix link against your signed-in LittleDB origin.");
  }
  return target.href;
}

export async function askForFix(
  text: string, agent: string, project: string | undefined, noWait: boolean, json: boolean,
  writeJson: (value: unknown) => void,
) {
  const connection = await savedApiConnection(project);
  const subject = `harness:${agent}`;
  try {
    await request(connection, z.object({ fixes: z.array(z.unknown()) }), "GET", "/v1/fixes" + query({ subject }));
  } catch (error) {
    if (error instanceof SubjectNotFoundError) throw new CliError(`No agent "${agent}" in this project.`);
    throw error;
  }
  const message = { text, context: { page: "subject", subject, says: "This agent does something wrong." } };
  const initial = await request(connection, fixConversation, "POST", sessions, { message });
  let link = fixLink(connection.url, initial.session.url);
  // The generic message scrubber can interpret an @ in a validated path as user info.
  const next = (prompt: string) => { process.stdout.write(`${prompt}: ${link}\n`); };
  if (noWait) {
    if (json) return writeJson(initial);
    line(sessionLine(initial.session));
    return next(initial.session.status === "waiting" ? fixPrompt(initial) : "LittleDB is reading the chats. Go on here");
  }
  await follow(connection, initial, json, {
    refresh: async path => {
      const view = await request(connection, fixConversation, "GET", path);
      link = fixLink(connection.url, view.session.url);
      return view;
    },
    printJson: writeJson,
    finish: view => next(fixPrompt(view)),
  });
}

async function ask({ args, json, flags, requireArgs, invalid }: Args) {
  const [action = "list", arg, ...extra] = args;
  if (action === "list") {
    if (arg !== undefined) throw invalid();
    const { project: slug, ...search } = flags({ project, limit, q: z.string().max(100).optional() });
    const result = await request(await savedApiConnection(slug), z.object({ sessions: z.array(session), partial: z.boolean().optional() }),
      "GET", sessions + query(search));
    return print(json, result, [...result.sessions.map(sessionLine), ...(result.partial ? ["Only recent conversations were searched."] : [])]);
  }
  if (action === "create" || action === "update") {
    const create = action === "create";
    const { project: slug, ...settings } = flags({ project, title: z.string().max(200).optional(), mode: mode.optional() });
    if (extra.length || (create ? arg !== undefined : !Object.keys(settings).length)) throw invalid();
    const path = create ? sessions : sessions + "/" + requireArgs(sessionId, arg);
    const result = await request(await savedApiConnection(slug), conversation, create ? "POST" : "PATCH", path, settings);
    return print(json, result, [sessionLine(result.session)]);
  }
  if (["show", "stream", "stop", "seen", "remove", "rate", "ratings"].includes(action)) {
    const { project: slug } = flags({ project });
    const path = sessions + "/" + requireArgs(sessionId, arg);
    if (action === "rate") {
      const [seq, value] = requireArgs(z.tuple([integer(0), thumbs]), extra);
      const result = await request(await savedApiConnection(slug), rating, "POST", path + "/ratings", { seq, thumbs: value });
      return print(json, result, [thumbLine(result)]);
    }
    if (extra.length) throw invalid();
    const connection = await savedApiConnection(slug);
    if (action === "ratings") {
      const result = await request(connection, z.object({ ratings: z.array(rating) }), "GET", path + "/ratings");
      return print(json, result, result.ratings.map(thumbLine));
    }
    if (action === "seen" || action === "remove") {
      const seen = action === "seen";
      const result = await request(connection, ok, seen ? "POST" : "DELETE", seen ? path + "/seen" : path);
      return print(json, result, [seen ? "Marked seen." : "Conversation removed."]);
    }
    const stop = action === "stop";
    const result = await request(connection, conversation, stop ? "POST" : "GET", stop ? path + "/stop" : path);
    if (action === "stream") return follow(connection, result, json);
    const lines = [sessionLine(result.session)];
    if (stop && result.session.stopRequested) lines.push("Stop requested.");
    if (!stop) {
      for (const item of result.items) lines.push(`${item.kind}${item.seq === undefined ? "" : " #" + item.seq}  ${item.text}`);
      for (const item of result.queued) lines.push("queued  " + item.text);
    }
    return print(json, result, lines);
  }

  const { project: slug, "no-wait": noWait } = flags({ project, "no-wait": z.boolean().optional() });
  const parts = action === "send" ? args.slice(1) : args;
  if (parts.length !== 1 && parts.length !== 2) throw invalid();
  const id = parts.length === 2 ? requireArgs(sessionId, parts[0]) : undefined;
  if (action !== "send" && !id && (action.startsWith("chat_") || ["approve", "decide", "decline", "actions"].includes(action))) throw invalid();
  const text = requireArgs(z.string().trim().min(1).max(20000), parts.at(-1));
  const connection = await savedApiConnection(slug);
  const result = await request(connection, conversation, "POST", id ? sessions + "/" + id + "/messages" : sessions,
    id ? { text } : { message: { text } });
  if (noWait) return print(json, result, [sessionLine(result.session)]);
  return follow(connection, result, json);
}

export async function runPersonal(group: Group, argv: string[]) {
  const input = parse(group, argv);
  if (input.help) return line(input.help);
  return { inbox, views, ask }[group](input);
}
