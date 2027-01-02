import { z } from "zod";
import { isLittleDBProblem, LittleDBError, type Transport } from "./http.js";
import {
  connected, done, serverContent, serverPolicy, serverStatus, serverTest, signInStarted,
  type AdditionServerContent, type AdditionServerPolicy, type AdditionServerTest,
} from "./addition-server.js";
import { safeMessage } from "./network-diagnostics.js";
import { ReasoningLevelSchema } from "./contract.js";
import { isModelId } from "./models.js";

// Filters describe the requested audience. Only the project service can decide
// whether those groups exist, which ones keep people apart and who may act.
export const additionId = z.string().regex(/^add_[A-Za-z0-9_-]{1,128}$/);
export const additionName = z.string().regex(/^[a-z0-9-]{1,64}$/);
const group = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
  .refine(name => !["person", "user", "agent", "scope", "model", "purpose"].includes(name));
const groupValue = z.string().min(1).max(200).refine(text => !/[\ud800-\udfff]/u.test(text));
const personId = z.string().max(200).refine(text => !!text.trim() && !/[\/\p{Cc}\ud800-\udfff]/u.test(text));
export const additionTitle = z.string().max(200).refine(text => !!text.trim() && !/[\p{Cc}\p{Zl}\p{Zp}\ud800-\udfff]/u.test(text));
const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);
const number = z.int().positive();
const kind = z.enum(["rule", "skill", "workflow"]);
const anyKind = z.enum(["rule", "skill", "server", "workflow"]);
const state = z.enum(["live", "proposed", "removed"]);
// z.record discards __proto__. A discarded selector could widen a write to everyone.
const record = z.custom<Record<string, string>>(data =>
  !!data && typeof data === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(data)) &&
  !["__proto__", "constructor", "prototype"].some(key => Object.hasOwn(data, key)));
const validGroups = (data: Record<string, string>) => Object.keys(data).length <= 32 && data.org !== "default";
const groups = record.pipe(z.record(group, groupValue)).refine(validGroups);
export const audience = record.pipe(z.record(z.union([group, z.literal("person")]), groupValue))
  .refine(data => validGroups(data) && (data.person === undefined || personId.safeParse(data.person).success));
const files = record.pipe(z.record(z.string(), z.string())).refine(data => Object.hasOwn(data, "SKILL.md"));
const person = z.strictObject({
  user: personId, groups,
  roles: z.array(slug).max(32).refine(names => new Set(names).size === names.length).optional(),
});

/** Exact group values and optionally a person. An empty object means everyone. */
export type AdditionWho = Readonly<Record<string, string>>;
/** From the app's authenticated session and membership records on the server. */
export type AdditionBy = {
  readonly user: string;
  readonly groups: AdditionWho;
  readonly roles?: readonly string[] | undefined;
};
type AsPerson = { readonly by: AdditionBy };
export type AdditionList = AsPerson & {
  readonly agent?: string;
  /** A `workflow` is a better version of one that the agent made in a chat. Only a review writes one. */
  readonly kind?: "rule" | "skill" | "server" | "workflow";
  readonly state?: "live" | "proposed" | "removed";
  readonly groups?: AdditionWho;
  readonly person?: string;
};
type Edits = AsPerson & { readonly note?: string };
type Rule = { readonly text: string; readonly description?: never; readonly files?: never; readonly hide?: never };
type Skill = { readonly text?: never; readonly description: string; readonly files: Readonly<Record<string, string>>; readonly hide?: never };
type Server = AdditionServerContent & { readonly text?: never; readonly files?: never; readonly listed?: never; readonly hide?: never };
/** A server of the project's list. The list says all about it, also when it changes later. */
type Listed = { readonly listed: string } & { readonly [K in "text" | "files" | "hide" | keyof AdditionServerContent]?: never };
/** What to know about an MCP server, and its tools that these chats don't get. One of the two is enough. An update keeps what it leaves out. */
type Note = { readonly description?: never; readonly files?: never } &
  ({ readonly text: string; readonly hide?: readonly string[] } | { readonly text?: string; readonly hide: readonly string[] });
export type AdditionCreate = Edits & {
  readonly name: string; readonly title?: string; readonly who: AdditionWho; readonly agent?: string;
} & ((Rule & { readonly kind: "rule"; readonly server?: never }) | (Note & { readonly kind: "rule"; /** The name of the server that it is about. */ readonly server: string }) | (Skill & { readonly kind: "skill" }) | ((Server | Listed) & { readonly kind: "server" }));
export type AdditionUpdate = Edits & (
  | ((Rule | Note | Skill | Server | Listed) & { readonly title?: string | null })
  | { readonly title: string | null; readonly note?: never; readonly text?: never; readonly description?: never; readonly files?: never; readonly url?: never; readonly listed?: never }
);

// Strip future response fields. Reject known private data in summaries and
// mixed receipt shapes before stripping could make them look legitimate.
function withoutFields(...keys: string[]) {
  return z.custom(data => !!data && typeof data === "object" && !keys.some(key => Object.hasOwn(data, key)));
}
const summary = z.object({
  title: additionTitle.optional(), by: z.object({ person: personId }).optional(),
  id: additionId, name: additionName, kind, who: audience, state, version: number,
  // Older servers omit the origin. Never infer it from the audience.
  from: z.enum(["developer", "people", "reviewer"]).optional(),
  // Only an undelegated developer can see an invalid audience.
  problem: z.string().min(1).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).optional(),
  createdAt: z.iso.datetime().optional(), updatedAt: z.iso.datetime().optional(),
  agent: slug.nullish(), fixed: z.boolean().optional(), liveVersion: number.nullish(),
});
const server = summary.extend({ kind: z.literal("server"), ...serverStatus });
const model = summary.omit({ title: true, by: true }).extend({
  kind: z.literal("model"), name: z.literal("model"), agent: slug,
  model: z.string().refine(isModelId).optional(), reasoning: ReasoningLevelSchema.optional(),
});
/** Only of a rule: the name of the MCP server that it is about. */
const about = { server: z.string().optional() };
// Keep opaque tokens safe to copy from CLI output. Only the server validates their scope.
export const additionCursor = z.string().max(256).regex(/^[A-Za-z0-9_][A-Za-z0-9._~+-]*$/);
const metadata = withoutFields("text", "files", "workflow", "description", "hash", "selectedVersion", "authorId", "createdBy").pipe(summary.extend(about));
// The same for a server: a list never says where it is.
const serverMetadata = withoutFields("url", "header", "tools", "description", "listed", "selectedVersion", "authorId", "createdBy", "holder").pipe(server);
const readable = z.union([metadata, serverMetadata]);
const modelMetadata = withoutFields("text", "files", "workflow", "description", "hash", "selectedVersion", "authorId", "createdBy").pipe(model);
const managed = z.union([readable, modelMetadata]);
const personListResponse = z.object({ additions: z.array(readable), nextCursor: additionCursor.nullish() });
export const listResponse = personListResponse.extend({ additions: z.array(managed) });
const personCreated = withoutFields("ok", "id").pipe(z.object({ addition: readable }));
const receipt = z.strictObject({ ok: z.literal(true), id: additionId });
const personMutationResponse = z.union([personCreated, receipt]);
export const mutationResponse = z.union([withoutFields("ok", "id").pipe(z.object({ addition: managed })), receipt]);
const workflow = z.object({
  handle: z.string().min(1), from: z.string().min(1), revision: number, changes: z.array(z.string()),
  id: z.string().min(1), description: z.string(), inputSchema: z.record(z.string(), z.unknown()), outputSchema: z.record(z.string(), z.unknown()),
  tools: z.array(z.string()), policy: z.string().optional(), models: z.array(z.string()).optional(),
});
/**
 * A better version of the workflow with the tool name `handle`. It fits only while that workflow's `hash` is still `from`.
 * `changes` says in words what gets better.
 */
export type AdditionWorkflow = z.infer<typeof workflow>;
const personDetailResponse = z.object({
  addition: z.discriminatedUnion("kind", [
    summary.extend({ kind: z.literal("rule"), selectedVersion: number, text: z.string(), ...about, hide: z.array(z.string()).optional() }),
    summary.extend({ kind: z.literal("skill"), selectedVersion: number, description: z.string(), files, hash: z.string().optional() }),
    summary.extend({ kind: z.literal("workflow"), selectedVersion: number, workflow }),
    server.extend({ selectedVersion: number, ...serverContent, listed: additionName.optional() }),
  ]),
  versions: z.array(z.object({ number, createdAt: z.iso.datetime().optional(), note: z.string().nullish() })),
});
export const detailResponse = personDetailResponse.extend({
  addition: z.discriminatedUnion("kind", [
    ...personDetailResponse.shape.addition.options,
    model.extend({ selectedVersion: number }),
  ]),
});
/** What waits for a yes, tried on the chats that led to it. `of` is the chat's run, `traceId` the new one. */
export const triesResponse = z.object({
  runs: z.int().min(0),
  tries: z.array(z.object({
    id: z.string(), status: z.enum(["held", "waiting", "running", "done", "failed", "canceled"]), scoring: z.boolean(), error: z.string().nullable(),
    worker: z.object({ waiting: z.boolean(), reason: z.string().optional() }).nullable(),
    of: z.string(), traceId: z.string().nullable(), asked: z.unknown(), before: z.unknown(), after: z.unknown(),
    checks: z.array(z.object({ name: z.string(), before: z.number().nullable(), after: z.number().nullable() })),
  })),
});
export const triedResponse = z.object({ started: z.int().min(0) });
export const previewResponse = z.object({
  gets: z.array(managed), replaced: z.array(z.object({ id: additionId, by: additionId })),
});
export type Addition = z.infer<typeof readable>;
export type ManagedAddition = z.infer<typeof managed>;
/** A write-only key changing an existing addition receives no audience or other metadata. */
export type AdditionReceipt = z.infer<typeof receipt>;
export type AdditionDetail = z.infer<typeof personDetailResponse>;
export type ManagedAdditionDetail = z.infer<typeof detailResponse>;
/** One earlier chat of this person, answered again with the addition. `of` is the chat's run and `traceId` the new one. */
export type AdditionTry = {
  readonly id: string; readonly status: "held" | "waiting" | "running" | "done" | "failed" | "canceled"; readonly error: string | null;
  readonly of: string; readonly traceId: string | null; readonly asked?: unknown; readonly before?: unknown; readonly after?: unknown;
};

/** Signing in to the MCP servers of a group or a person. LittleDB keeps the sign-in, and no call here ever returns one. */
export type AdditionSignIns = {
  /** Opens the server's own sign-in: send the person's browser to `url`. They come back to `returnTo` with `littledb_sign_in=<code>`. */
  signIn(id: string, input: AsPerson & { readonly returnTo: string; readonly key?: never }): Promise<{ url: string; expiresAt: string }>;
  /** Hands over a key for a server that takes one. */
  signIn(id: string, input: AsPerson & { readonly key: string; readonly returnTo?: never }): Promise<{ connected: true }>;
  /** With the code of the return address. Supply the person of this request again: only who started can finish. */
  finishSignIn(id: string, input: AsPerson & { readonly code: string }): Promise<{ connected: true }>;
  signOut(id: string, options: AsPerson): Promise<{ ok: true }>;
  /** Asks the server for its tools. */
  test(id: string, options: AsPerson): Promise<AdditionServerTest>;
  /** The servers that this project offers to people, and whether they may add others. */
  servers(options: AsPerson): Promise<AdditionServerPolicy>;
};

/** Use a project key on your server. Supply a verified person on every call, never raw client input. */
export type Additions = AdditionSignIns & {
  list(options: AdditionList): Promise<readonly Addition[]>;
  get(id: string, options: AsPerson & { readonly version?: number }): Promise<AdditionDetail>;
  /** What a proposal answers in the chats that led to it. Only for one that is this person's alone. `runs` counts those chats. */
  tries(id: string, options: AsPerson): Promise<{ readonly runs: number; readonly tries: readonly AdditionTry[] }>;
  create(input: AdditionCreate): Promise<Addition>;
  update(id: string, input: AdditionUpdate): Promise<Addition | AdditionReceipt>;
  approve(id: string, options: AsPerson): Promise<Addition | AdditionReceipt>;
  restore(id: string, options: AsPerson & { readonly version?: number }): Promise<Addition | AdditionReceipt>;
  remove(id: string, options: AsPerson): Promise<Addition | AdditionReceipt>;
};

export function includesAudience(who: AdditionWho, required: AdditionWho) {
  return Object.entries(required).every(([name, value]) => Object.hasOwn(who, name) && who[name] === value);
}

export function additionQuery(who: AdditionWho, agent?: string, kind?: string, state?: string) {
  const query = new URLSearchParams();
  if (agent !== undefined) query.set("agent", agent);
  if (kind !== undefined) query.set("kind", kind);
  if (state !== undefined) query.set("state", state);
  for (const [name, value] of Object.entries(who)) {
    if (name === "person") query.set("person", value);
    else query.append("group", `${name}:${value}`);
  }
  return query;
}

// Do not silently rewrite JSON values. Refuse an echoed credential instead.
export function safeAdditionResponse(data: unknown, key: string) {
  const raw = JSON.stringify(data);
  return !!raw && safeMessage(raw, [key]) === raw && !/(?:ldbm|ldbak|ldbgk|ldb)_[A-Za-z0-9_-]+|gcm2:/i.test(raw);
}

const problemStatus = new Map([
  ["bad_request", 400], ["unauthenticated", 401], ["invalid_api_key", 401], ["forbidden", 403],
  ["not_found", 404], ["conflict", 409], ["project_deleted", 410], ["unprocessable", 422],
  ["rate_limited", 429], ["unavailable", 503],
]);

type AdditionRequest = {
  by?: AdditionBy; who?: AdditionWho; title?: string | null; text?: string; note?: string;
  description?: string | undefined; files?: Readonly<Record<string, string>>;
  url?: string; header?: string | undefined; returnTo?: string; key?: string; code?: string;
};

// Only the server's public message may reach the caller. Never forward details,
// the transport's formatted URL, or an echo of the identity or authored content.
export function additionProblem(status: number, body: unknown, key: string, data: AdditionRequest, filters: string[] = []) {
  if (!isLittleDBProblem(body) || Object.keys(body).length !== 1 ||
      Object.keys(body.error).some(field => !["code", "message", "details"].includes(field))) return;
  const { code, message } = body.error;
  if (problemStatus.get(code) !== status) return;
  if (message.length > 1500) return { code, message: undefined };
  if (!message.trim()) return;

  const privateValues = [
    data.by?.user, ...Object.values(data.by?.groups ?? {}), ...(data.by?.roles ?? []),
    ...Object.values(data.who ?? {}), ...filters, data.title?.trim(), data.text, data.note, data.description,
    data.url, data.returnTo, data.key, data.code,
    ...Object.keys(data.files ?? {}), ...Object.values(data.files ?? {}),
  ];
  // A short ID such as "u" must not hide every sentence containing that letter.
  const words = new Set(message.split(/[^\p{L}\p{N}_-]+/u));
  const unsafe = !safeAdditionResponse(message, key) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\bbearer\s|<\/?[a-z][^>]*>/iu.test(message) ||
    /:\/\/|%3a%2f%2f|(?:\/|%2f)additions|\b(?:by|group|person)(?:=|%3d)/i.test(message) ||
    privateValues.some(value => value && (value.length <= 2 && /^\w+$/.test(value) ? words.has(value) : message.includes(value)));
  return { code, message: unsafe ? undefined : message };
}

class AdditionRefusal extends LittleDBError {}
const asPerson = z.strictObject({ by: person });
const selected = asPerson.extend({ version: number.optional() });
const filters = asPerson.extend({
  groups: groups.optional(), person: personId.optional(),
  agent: slug.optional(), kind: anyKind.optional(), state: state.optional(),
});
const edits = asPerson.extend({ note: z.string().max(1000).optional() });
const create = edits.extend({ name: additionName, title: additionTitle.optional(), agent: slug.optional(), who: audience });
const rule = { text: z.string().refine(text => !!text.trim() && new TextEncoder().encode(text).length <= 65536) };
const skill = { description: z.string().min(1).max(1024), files };
const note = { text: z.string().optional(), hide: z.array(z.string()).optional() };
const says = ({ text, hide }: { text?: string | undefined; hide?: string[] | undefined }) => text !== undefined || hide !== undefined;
const creating = z.union([create.extend({ kind: z.literal("rule"), ...rule }), create.extend({ kind: z.literal("rule"), server: z.string().min(1), ...note }).refine(says), create.extend({ kind: z.literal("skill"), ...skill }),
  create.extend({ kind: z.literal("server"), ...serverContent }), create.extend({ kind: z.literal("server"), listed: additionName })]);
const change = edits.extend({ title: additionTitle.nullable().optional() });
const updating = z.union([change.extend(rule), change.extend(skill), change.extend(serverContent), change.extend({ listed: additionName }), change.extend(note).refine(says), asPerson.extend({ title: additionTitle.nullable() })]);

function input<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) throw new TypeError("Invalid addition request. Supply the signed-in person and their groups from your server.");
  return result.data;
}

export function createAdditions(transport: Transport, key: string): Additions {
  const invalid = () => new LittleDBError("LittleDB returned an invalid addition response.", 502, "unexpected_response");
  const path = (id: string) => `/additions/${input(additionId, id)}`;
  async function request<T extends z.ZodType>(
    schema: T, method: "GET" | "POST" | "PATCH" | "DELETE", route: string,
    data: { by: AdditionBy }, query = new URLSearchParams(),
  ): Promise<z.output<T>> {
    if (!/^ldb_[a-zA-Z0-9_-]+$/.test(key)) throw new TypeError("Additions require a server-side project API key.");
    if (method === "GET") query.set("by", JSON.stringify(data.by));
    const url = route + (query.size ? `?${query}` : "");
    let result: unknown;
    try {
      result = await transport.request(method, url, method === "GET" ? undefined : data, { redirect: "manual" },
        (status, body, headers) => {
          if (status < 400 || headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return;
          const groups = query.getAll("group").map(pair => pair.slice(pair.indexOf(":") + 1));
          const problem = additionProblem(status, body, key, data, [...groups, query.get("person") ?? ""]);
          if (problem) throw new AdditionRefusal(problem.message ?? `LittleDB additions returned HTTP ${status}.`, status, problem.code);
        });
    } catch (error) {
      if (error instanceof AdditionRefusal) throw error;
      // Transport errors can include the URL, response details or a network cause.
      const status = error instanceof LittleDBError ? error.status : 0;
      throw new LittleDBError(status ? `LittleDB additions returned HTTP ${status}.` : "Could not reach LittleDB additions.",
        status, status ? `http_${status}` : "network");
    }
    const parsed = schema.safeParse(result);
    if (!parsed.success || !safeAdditionResponse(result, key)) {
      throw invalid();
    }
    return parsed.data;
  }

  // An unexpected response to a delegated request must not reach the app.
  function checked(item: Addition, by: AdditionBy, id?: string) {
    const identity: AdditionWho = { ...by.groups, person: by.user };
    // Of a server, a person hears why their chats leave it out.
    if ((item.problem !== undefined && item.kind !== "server") || (id !== undefined && item.id !== id) || !includesAudience(identity, item.who)) throw invalid();
    return item;
  }
  function changed(result: z.output<typeof personMutationResponse>, by: AdditionBy, id: string) {
    if ("addition" in result) return checked(result.addition, by, id);
    if (result.id !== id) throw invalid();
    return result;
  }
  async function signingIn(id: string, options: unknown) {
    const data = input(z.union([asPerson.extend({ returnTo: z.string().min(1) }), asPerson.extend({ key: z.string().min(1) })]), options);
    return await ("key" in data ? request(connected, "POST", path(id) + "/sign-in", data) : request(signInStarted, "POST", path(id) + "/sign-in", data));
  }
  return {
    signIn: signingIn as Additions["signIn"],
    async finishSignIn(id, options) {
      return await request(connected, "POST", path(id) + "/sign-in/finish", input(asPerson.extend({ code: z.string().min(1) }), options));
    },
    async signOut(id, options) {
      return await request(done, "DELETE", path(id) + "/sign-in", input(asPerson, options));
    },
    async test(id, options) {
      return await request(serverTest, "POST", path(id) + "/test", input(asPerson, options));
    },
    async servers(options) {
      return await request(serverPolicy, "GET", "/additions/servers", input(asPerson, options));
    },
    async list(options) {
      const { by, groups, person, agent, kind, state } = input(filters, options);
      const who = { ...groups, ...(person === undefined ? {} : { person }) };
      const query = additionQuery(who, agent, kind, state);
      const items: Addition[] = [];
      const cursors = new Set<string>();
      const ids = new Set<string>();
      for (;;) {
        const page = await request(personListResponse, "GET", "/additions", { by }, query);
        if (page.nextCursor && cursors.has(page.nextCursor)) throw invalid();
        for (const item of page.additions) {
          if (ids.has(item.id) || !includesAudience(item.who, who) || item.state !== (state ?? "live") ||
              (agent !== undefined && item.agent !== agent) || (kind !== undefined && item.kind !== kind)) throw invalid();
          ids.add(item.id);
          items.push(checked(item, by));
        }
        if (!page.nextCursor) return items;
        cursors.add(page.nextCursor);
        query.set("cursor", page.nextCursor);
      }
    },
    async get(id, options) {
      const { by, version } = input(selected, options);
      const detail = await request(personDetailResponse, "GET", path(id), { by }, new URLSearchParams(version ? { version: String(version) } : {}));
      checked(detail.addition, by, id);
      if (version && detail.addition.selectedVersion !== version) throw invalid();
      return detail;
    },
    async tries(id, options) {
      const { runs, tries } = await request(triesResponse, "GET", path(id) + "/tries", input(asPerson, options));
      return { runs, tries: tries.map(({ scoring: _scoring, worker: _worker, checks: _checks, ...each }) => each) };
    },
    async create(options) {
      const data = input(creating, options);
      const result = await request(personCreated, "POST", "/additions", data);
      const item = checked(result.addition, data.by);
      if (item.kind !== data.kind || item.name !== data.name ||
          !includesAudience(item.who, data.who) || !includesAudience(data.who, item.who)) throw invalid();
      return item;
    },
    async update(id, options) {
      const data = input(updating, options);
      const result = await request(personMutationResponse, "PATCH", path(id), data);
      return changed(result, data.by, id);
    },
    async approve(id, options) {
      const data = input(asPerson, options);
      const result = await request(personMutationResponse, "POST", path(id) + "/approve", data);
      return changed(result, data.by, id);
    },
    async restore(id, options) {
      const data = input(selected, options);
      const result = await request(personMutationResponse, "POST", path(id) + "/restore", data);
      return changed(result, data.by, id);
    },
    async remove(id, options) {
      const data = input(asPerson, options);
      const result = await request(personMutationResponse, "DELETE", path(id), data);
      return changed(result, data.by, id);
    },
  };
}
