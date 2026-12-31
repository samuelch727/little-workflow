import { attachedCachePartition, memoryGroups } from "./memory-groups.js";
import { createTestShapeStore } from "./testing-shapes.js";
import { createTestOutcomeStore, type TestOutcome } from "./testing-outcomes.js";
import { createTestPlanStore } from "./testing-plans.js";
import { createTestFeedbackStore, type TestScore } from "./testing-feedback.js";
import type { StoredWorkflowPlan } from "./contract.js";
// `@little-stack/littledb/testing`: LittleDB in memory, for your app's tests. It answers the same
// `/v1` requests the client sends, so `managedHarness`, `resolve`, tracing, feedback and outcomes run as
// they do against a server, and the test sets which version is live, starts a trial, rolls back
// or takes LittleDB down.
import { createLittleDB, type LittleDB, type LittleDBOptions } from "./client.js";
import {
  IngestBatchSchema,
  ResolveRequestSchema,
  type ClaimedRun,
  type SpanInput,
  type TraceInput,
} from "./contract.js";
import type { ResolvedModel } from "./contract.js";
import { modelOfContent } from "./models.js";
import { bucket, sha256Hex } from "./util.js";
import type { MemoryStoreFile } from "./memory.js";

export type { TestScore } from "./testing-feedback.js";
export type { TestOutcome } from "./testing-outcomes.js";

/** A version as the test server keeps it. */
export type TestVersion = {
  readonly id: string;
  readonly number: number;
  status: "draft" | "trial" | "approved" | "retired" | "rejected";
  readonly content: Record<string, unknown>;
  readonly origin: "code" | "test";
};

type TestSubject = {
  readonly ref: string;
  readonly versions: TestVersion[];
  liveId: string | null;
  /** The bootstrap content LittleDB last saw from code. */
  codeHash: string | null;
  trial: { readonly id: string; readonly versionId: string; readonly share: number } | null;
  /** Proposals opened for changes in code. */
  readonly codeProposals: { readonly id: string; readonly versionId: string }[];
  schema?: Record<string, unknown>;
};

/** A change to managed memory waiting for a person, or decided. */
export type TestMemoryChange = {
  readonly id: string;
  readonly space: string;
  readonly org: string;
  status: "waiting" | "approved" | "rejected";
  readonly origin: "agent";
  edits: { readonly path: string; readonly op: "put" | "delete"; readonly content?: string }[];
  readonly sessionId?: string;
  by?: { readonly id: string; readonly label?: string; readonly role?: string };
  said?: string;
  traceId?: string;
};

type TestMemoryKeys = Readonly<Record<string, string>>;

export type TestMemoryLayer = {
  readonly slug: string;
  readonly name?: string;
  readonly folder?: string;
  readonly keys?: readonly string[];
  readonly writable?: boolean;
  readonly review?: "person" | "after" | "none";
};

type TestMemorySpace = Omit<TestMemoryLayer, "keys" | "review"> & {
  readonly id: string;
  readonly keys: readonly string[];
  review: NonNullable<TestMemoryLayer["review"]>;
  readonly copies: Map<string, TestMemoryCopy>;
};

type TestMemoryCopy = {
  readonly id: string;
  readonly keys: TestMemoryKeys;
  readonly files: Map<string, { content: string; revision: string; updatedAt: number }>;
  readonly snapshots: Map<string, Readonly<Record<string, string>>>;
};

export type TestLittleDBOptions = Omit<LittleDBOptions, "url" | "apiKey" | "fetch"> & {
  /** Versions live from the start, by `kind:slug` (`harness:support-desk`). */
  readonly live?: Readonly<Record<string, Record<string, unknown>>> | undefined;
  /** The project's default agent model, which a harness version without one runs. Default DeepSeek Flash on your key. */
  readonly agentModel?: { readonly id: string; readonly paidBy: "key" | "credits" } | undefined;
};

export type TestLittleDB = {
  /** A real client, talking to the in-memory LittleDB. */
  readonly db: LittleDB;
  /**
   * Another real client of the same in-memory LittleDB, with nothing cached, as a second process
   * or a restarted one has. Its requests are recorded in `requests` too.
   */
  connect(options?: Omit<LittleDBOptions, "url" | "apiKey" | "fetch">): LittleDB;
  /** Make this content the live version of `kind:slug`; returns its version id. */
  setLive(ref: string, content: Record<string, unknown>): string;
  /** Put a candidate in a trial against the live version, for `share` of sessions (default all). Returns its version id. */
  startTrial(ref: string, content: Record<string, unknown>, share?: number): string;
  /** Stop the trial: its candidate goes back to draft, and sessions on it move to the live version at their next check. */
  stopTrial(ref: string): void;
  /** Roll the live version back to the one before it: sessions on it move off at their next check. */
  rollback(ref: string): void;
  /** Every version of `kind:slug`, oldest first. */
  versions(ref: string): readonly TestVersion[];
  /** Proposals LittleDB opened because the bootstrap in your code changed. */
  codeProposals(ref: string): readonly { readonly id: string; readonly versionId: string }[];
  /** The JSON Schema your code declared for `kind:slug`, if it sent one. */
  schemaOf(ref: string): Record<string, unknown> | undefined;
  /** Make LittleDB unreachable (every request fails) or reachable again. */
  setDown(down: boolean): void;
  /** Queue an experiment run for an eval worker to claim. It is a first attempt with live tools unless you say otherwise. */
  queueRun(run: Omit<ClaimedRun, "tools" | "attempt"> & Partial<Pick<ClaimedRun, "tools" | "attempt">>): void;
  readonly traces: ReadonlyMap<string, TraceInput>;
  /** Stored workflow plans, keyed by JSON.stringify([workflow, hash]). */
  readonly plans: ReadonlyMap<string, StoredWorkflowPlan>;
  spansOf(traceId: string): SpanInput[];
  /** Ingested scores and user feedback, keyed by score id. */
  readonly scores: ReadonlyMap<string, TestScore>;
  /** Visible session outcomes, keyed by receipt id. */
  readonly outcomes: ReadonlyMap<string, TestOutcome>;
  /** Every request the client made: method, path and body. */
  readonly requests: readonly { readonly method: string; readonly path: string; readonly body: unknown }[];
  /** Define LittleDB layers and inspect their copies in an application test. */
  readonly memory: {
    defineKey(name: string): void;
    defineLayer(layer: TestMemoryLayer): void;
    attach(subject: string, ...layers: string[]): void;
    files(space: string, keys?: TestMemoryKeys): Record<string, string>;
    /** Org changes waiting for a person, oldest first. */
    waiting(): readonly TestMemoryChange[];
    /** Every change, decided or not. */
    readonly changes: readonly TestMemoryChange[];
    approve(changeId: string): void;
    reject(changeId: string): void;
    /** What the Memory tab's review setting would do: `person`, `after` or `none`. */
    setReview(space: string, review: "person" | "after" | "none"): void;
    /** A member's edit in the Memory tab. */
    put(space: string, path: string, content: string, keys?: TestMemoryKeys): void;
  };
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v,
  );

/** LittleDB in memory, with a client connected to it. */
export function testLittleDB(options: TestLittleDBOptions = {}): TestLittleDB {
  const { live, agentModel, ...clientOptions } = options;
  const planStore = createTestPlanStore();
  const shapeStore = createTestShapeStore();
  const subjects = new Map<string, TestSubject>();
  const traces = new Map<string, TraceInput>();
  const outcomeStore = createTestOutcomeStore(traces);
  const spans = new Map<string, SpanInput>();
  const scores = new Map<string, TestScore>();
  const feedbackStore = createTestFeedbackStore(traces, spans, scores);
  const requests: { method: string; path: string; body: unknown }[] = [];
  const runs: ClaimedRun[] = [];
  let down = false;
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}_test_${String(++counter)}`;

  const subjectOf = (ref: string): TestSubject => {
    let found = subjects.get(ref);
    if (found === undefined) {
      found = { ref, versions: [], liveId: null, codeHash: null, trial: null, codeProposals: [] };
      subjects.set(ref, found);
    }
    return found;
  };
  const addVersion = (subject: TestSubject, content: Record<string, unknown>, status: TestVersion["status"], origin: TestVersion["origin"]) => {
    const version: TestVersion = { id: nextId("ver"), number: subject.versions.length + 1, status, content: structuredClone(content), origin };
    subject.versions.push(version);
    return version;
  };
  const byId = (subject: TestSubject, id: string | null) => subject.versions.find((v) => v.id === id);
  const makeLive = (subject: TestSubject, version: TestVersion) => {
    const before = byId(subject, subject.liveId);
    if (before !== undefined && before !== version) before.status = "retired";
    version.status = "approved";
    subject.liveId = version.id;
  };
  for (const [ref, content] of Object.entries(live ?? {})) {
    const subject = subjectOf(ref);
    const version = addVersion(subject, content, "approved", "test");
    makeLive(subject, version);
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  function resolve(body: unknown): Response {
    const parsed = ResolveRequestSchema.safeParse(body);
    if (!parsed.success) return json(400, { error: { code: "bad_request", message: parsed.error.message } });
    const input = parsed.data;
    const subject = subjectOf(`${input.kind}:${input.slug}`);
    if (input.schema !== undefined) subject.schema = input.schema;
    let code: { state: string; versionId: string | null; proposalId: string | null } | undefined;
    if (input.bootstrap !== undefined) {
      const hash = sha256Hex(canonical(input.bootstrap));
      if (subject.liveId === null) {
        const version = addVersion(subject, input.bootstrap, "approved", "code");
        makeLive(subject, version);
        subject.codeHash = hash;
      } else if (subject.codeHash === null) {
        subject.codeHash = hash;
        code = { state: "in_sync", versionId: null, proposalId: null };
      } else if (subject.codeHash === hash) {
        code = { state: "in_sync", versionId: null, proposalId: null };
      } else {
        const version = addVersion(subject, input.bootstrap, "draft", "code");
        const proposal = { id: nextId("prp"), versionId: version.id };
        subject.codeProposals.push(proposal);
        subject.codeHash = hash;
        code = { state: "changed", versionId: version.id, proposalId: proposal.id };
      }
    }
    const liveVersion = byId(subject, subject.liveId);
    let chosen = liveVersion;
    let mode = liveVersion === undefined ? "none" : "live";
    const trial = subject.trial;
    if (trial !== null && input.stickyKey !== undefined && bucket(`${input.stickyKey}:${trial.id}`) < trial.share) {
      chosen = byId(subject, trial.versionId);
      mode = "trial";
    }
    let current: { versionId: string; status: string | null; revoked: boolean } | undefined;
    if (input.currentVersionId !== undefined) {
      const was = byId(subject, input.currentVersionId);
      current = { versionId: input.currentVersionId, status: was?.status ?? null, revoked: was === undefined || was.status === "rejected" || was.status === "draft" };
    }
    return json(200, {
      subjectId: `sub_${input.slug}`,
      ...(input.outputShapes === undefined ? {} : { unknownShapes: shapeStore.unknown(input.outputShapes) }),
      versionId: chosen?.id ?? null,
      number: chosen?.number ?? null,
      status: chosen === undefined ? null : mode === "trial" ? "trial" : "live",
      mode,
      content: chosen?.content ?? null,
      channel: input.channel ?? "production",
      ...(current === undefined ? {} : { current }),
      ...(code === undefined ? {} : { code }),
      ...(input.kind === "harness" ? { model: modelFor(chosen?.content) } : {}),
    });
  }

  /** A harness's model as LittleDB answers it: the version's `provider/model`, else the project's default. */
  function modelFor(content: Record<string, unknown> | undefined): ResolvedModel {
    const fallback = agentModel ?? { id: "deepseek/deepseek-flash", paidBy: "key" as const };
    const own = modelOfContent(content);
    return own === undefined ? { ...fallback, source: "project" } : { id: own, paidBy: own === fallback.id ? fallback.paidBy : "key", source: "version" };
  }

  // --- Managed memory ---------------------------------------------------------------------------
  const memorySpaces = new Map<string, TestMemorySpace>();
  const memoryKeys = new Set(["org", "person"]);
  const memoryAttachments = new Map<string, readonly string[]>();
  const memoryChanges: (TestMemoryChange & { updatedAt: number })[] = [];
  const pendingCopies = new Map<string, TestMemoryCopy>();
  const leases = new Map<string, { space: TestMemorySpace; copy: TestMemoryCopy; writable: boolean;
    session: string; by?: TestMemoryChange["by"] }>();
  let memoryClock = 0;
  const normalizedSubject = (subject: string) => subject.replace(/^harness:/u, "");
  const spaceOf = (slug: string) => {
    const space = memorySpaces.get(slug);
    if (space === undefined) throw new Error(`testLittleDB: unknown memory layer ${slug}`);
    return space;
  };
  // The fake has no project grouping rules. Isolate every supplied group, even
  // when the layer itself only declares team or person.
  const copyKeys = (space: TestMemorySpace, keys: TestMemoryKeys) =>
    Object.fromEntries(Object.entries(keys).filter(([name]) => name !== "person" || space.keys.includes("person")));
  const partition = (space: TestMemorySpace, keys: TestMemoryKeys) =>
    attachedCachePartition(space.id, copyKeys(space, keys));
  const copyOf = (space: TestMemorySpace, keys: TestMemoryKeys) => {
    const key = partition(space, keys);
    let copy = space.copies.get(key);
    if (copy === undefined) {
      copy = {
        id: nextId("mcopy"),
        keys: copyKeys(space, keys),
        files: new Map(), snapshots: new Map(),
      };
      space.copies.set(key, copy);
    }
    return copy;
  };
  const applyEdits = (copy: TestMemoryCopy, edits: TestMemoryChange["edits"]): MemoryStoreFile[] => {
    const updatedAt = ++memoryClock;
    return edits.map(({ path, op, content }) => {
      const revision = op === "put" || copy.files.has(path) ? nextId("mrev") : null;
      if (op === "delete") copy.files.delete(path);
      else copy.files.set(path, { content: content ?? "", revision: revision!, updatedAt });
      return { path, op, revision };
    });
  };
  const waitingOf = (copy: TestMemoryCopy, sessionId: string) =>
    memoryChanges.find((change) => change.status === "waiting" && change.sessionId === sessionId &&
      pendingCopies.get(change.id) === copy);

  function memoryLoad(body: Record<string, unknown>): Response {
    const bytes = isPlainRecord(body.list) ? body.list.bytes : undefined;
    if (body.list !== undefined && (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 500 || bytes > 64_000)) {
      return json(400, { error: { code: "bad_request", message: "Invalid memory note budget." } });
    }
    const keys = Object.fromEntries(Object.entries(isPlainRecord(body.keys) ? body.keys : {}).flatMap(
      ([name, value]) => typeof value === "string" ? [[name, value] as const] : [],
    ));
    const attachments = memoryAttachments.get(normalizedSubject(String(body.subject))) ?? [];
    const layers = attachments.map(spaceOf).filter((space) => space.keys.every((key) => Object.hasOwn(keys, key)))
      .map((space) => memoryLoadLayer(space, copyOf(space, keys), body, bytes as number | undefined));
    return json(200, { attachments: attachments.length, layers });
  }

  function memoryLoadLayer(space: TestMemorySpace, copy: TestMemoryCopy, body: Record<string, unknown>, bytes: number | undefined) {
    const session = String(body.session);
    const files: Record<string, string> = Object.create(null);
    const revisions: Record<string, string> = Object.create(null);
    const dates = new Map<string, number>();
    for (const [path, file] of copy.files) {
      files[path] = file.content;
      revisions[path] = file.revision;
      dates.set(path, file.updatedAt);
    }
    const own = waitingOf(copy, session);
    for (const e of own?.edits ?? []) {
      if (e.op === "delete") {
        delete files[e.path];
        delete revisions[e.path];
        dates.delete(e.path);
      } else {
        files[e.path] = e.content ?? "";
        revisions[e.path] = own!.id;
        dates.set(e.path, own!.updatedAt);
      }
    }
    let listing: { order: string[]; bytes: number } | undefined;
    let cut: string[] | undefined;
    if (typeof bytes === "number") {
      const order = [...dates.keys()]
        .filter((path) => !path.split("/").some((part) => part.startsWith(".")))
        .sort((a, b) => dates.get(b)! - dates.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
      listing = { order, bytes };
      cut = cutMemoryNote(order, files, bytes);
    }
    const snapshot = `msnap_test_${sha256Hex(canonical([copy.id, revisions, bytes, cut])).slice(0, 16)}`;
    const have = isPlainRecord(body.have) ? body.have[space.id] : undefined;
    const prior = typeof have === "string" ? copy.snapshots.get(have) : undefined;
    copy.snapshots.set(snapshot, revisions);
    const sendFiles = prior === undefined ? files : Object.fromEntries(
      Object.entries(files).filter(([path]) => revisions[path] !== prior[path] || revisions[path] === own?.id),
    );
    const writable = body.writable === true && space.writable !== false;
    const lease = nextId("mlease");
    leases.set(lease, { space, copy, writable, session,
      ...(isPlainRecord(body.by) ? { by: body.by as TestMemoryChange["by"] & object } : {}) });
    const personal = space.keys.includes("person");
    return {
      layer: {
        id: space.id, slug: space.slug, name: space.name ?? space.slug, personal,
        folder: space.folder ?? `/persistent/${space.slug}`, writable, review: space.review, copy: copy.id,
        level: writable ? "write" : "read", waits: writable && !personal && space.review === "person", pinsWait: writable && !personal,
      },
      files: sendFiles, revisions, snapshot, lease,
      ...(listing === undefined ? {} : { listing }),
      ...(prior === undefined ? {} : { since: have }),
    };
  }

  function memoryStore(body: Record<string, unknown>): Response {
    const lease = typeof body.lease === "string" ? leases.get(body.lease) : undefined;
    if (lease === undefined) return json(400, { error: { code: "bad_lease", message: "The memory lease is not valid; load the memory again." } });
    if (!lease.writable) return json(403, { error: { code: "forbidden", message: "This turn loaded the memory read-only, so it can't change it." } });
    const { space, copy } = lease;
    const edits: TestMemoryChange["edits"] = [
      ...Object.entries({ ...(body.created as Record<string, string> | undefined), ...(body.updated as Record<string, string> | undefined) }).map(([path, content]) => ({ path, op: "put" as const, content })),
      ...((body.deleted as string[] | undefined) ?? []).map((path) => ({ path, op: "delete" as const })),
    ];
    if (edits.length === 0) return json(200, { status: "unchanged", revisions: [] });
    const context = {
      ...(lease.by === undefined ? {} : { by: lease.by }),
      ...(typeof body.said === "string" ? { said: body.said } : {}),
      ...(typeof body.traceId === "string" ? { traceId: body.traceId } : {}),
    };
    if (space.review === "none") {
      return json(200, { status: "saved", revisions: applyEdits(copy, edits) });
    }
    if (space.review === "after") {
      const revisions = applyEdits(copy, edits);
      const change = { id: nextId("mchg"), space: space.slug, org: copy.keys.org ?? "default", status: "approved" as const, origin: "agent" as const, edits, sessionId: lease.session, updatedAt: ++memoryClock, ...context };
      memoryChanges.push(change);
      return json(200, { status: "saved", change: change.id, revisions });
    }
    const revisions = edits.map(({ path, op }) => ({ path, op, revision: null }));
    const open = waitingOf(copy, lease.session);
    if (open !== undefined) {
      const merged = new Map(open.edits.map((e) => [e.path, e]));
      for (const e of edits) merged.set(e.path, e);
      open.edits = [...merged.values()];
      Object.assign(open, context, { updatedAt: ++memoryClock });
      return json(200, { status: "waiting", change: open.id, revisions });
    }
    const change = { id: nextId("mchg"), space: space.slug, org: copy.keys.org ?? "default", status: "waiting" as const, origin: "agent" as const, edits, sessionId: lease.session, updatedAt: ++memoryClock, ...context };
    pendingCopies.set(change.id, copy);
    memoryChanges.push(change);
    return json(200, { status: "waiting", change: change.id, revisions });
  }

  function memoryPerson(method: string, url: URL): Response {
    const invalid = () => json(400, { error: { code: "bad_request", message: "Invalid memory groups." } });
    if (url.searchParams.has("org") || url.searchParams.has("keys") || url.searchParams.getAll("groups").length !== 1) return invalid();
    let supplied: unknown;
    try { supplied = JSON.parse(url.searchParams.get("groups")!); } catch { return invalid(); }
    const parsed = memoryGroups.safeParse(supplied);
    if (!parsed.success) return invalid();
    const groups = parsed.data;
    const user = url.searchParams.get("user") ?? "";
    const matches = [...memorySpaces.values()].flatMap((space) => [...space.copies.entries()]
      .filter(([, copy]) => {
        const { person, ...values } = copy.keys;
        // As the server does: a chat with more groups than a layer needs still finds its copy.
        return person === user && Object.entries(values).every(([name, value]) => groups[name] === value);
      })
      .map(([key, copy]) => ({ space, key, copy })));
    if (method === "GET") {
      return json(200, { user, spaces: matches.map(({ space, copy: { keys: { person: _, ...groups }, files } }) => ({
        copy: { user, groups },
        space: { slug: space.slug },
        files: [...files].map(([path, f]) => ({ path, summary: null, content: f.content, updatedAt: null })),
      })) });
    }
    if (url.pathname.endsWith("/files")) {
      const match = matches.find(({ space }) => space.slug === url.searchParams.get("space"));
      if (!match?.copy.files.delete(url.searchParams.get("path") ?? "")) {
        return json(404, { error: { code: "not_found", message: "Memory file not found" } });
      }
      return json(200, { ok: true });
    }
    let count = 0;
    for (const { space, copy, key } of matches) {
      count += copy.files.size;
      space.copies.delete(key);
    }
    return json(200, { files: count });
  }

  const decide = (changeId: string, status: "approved" | "rejected") => {
    const change = memoryChanges.find((item) => item.id === changeId);
    const copy = pendingCopies.get(changeId);
    if (change === undefined || change.status !== "waiting" || copy === undefined) {
      throw new Error(`testLittleDB: no waiting memory change ${changeId}`);
    }
    change.status = status;
    pendingCopies.delete(changeId);
    if (status === "approved") applyEdits(copy, change.edits);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = `${url.pathname}${url.search}`;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ method, path, body });
    if (down) throw new TypeError("fetch failed: LittleDB is down (testLittleDB)");
    const shapeResponse = shapeStore.route(method, path, body);
    if (shapeResponse) return json(shapeResponse.status, shapeResponse.body);
    const planResponse = planStore.route(method, path, body);
    if (planResponse) return json(planResponse.status, planResponse.body);
    const outcomeResponse = outcomeStore.route(method, url, body);
    if (outcomeResponse) return json(outcomeResponse.status, outcomeResponse.body);
    if (method === "GET" && path === "/v1/subjects") return json(200, { subjects: [...subjects.keys()].map((ref) => ({ ref })) });
    if (method === "POST" && path === "/v1/resolve") return resolve(body);
    if (method === "POST" && path === "/v1/resolve/batch") {
      const answers = (isPlainRecord(body) && Array.isArray(body.items) ? body.items : []).map(resolve);
      return answers.find((answer) => !answer.ok) ?? json(200, { items: await Promise.all(answers.map((answer) => answer.json())) });
    }
    if (method === "POST" && path === "/v1/ingest") {
      const parsed = IngestBatchSchema.safeParse(body);
      if (!parsed.success) return json(400, { error: { code: "bad_request", message: parsed.error.message } });
      for (const trace of parsed.data.traces ?? []) traces.set(trace.id, { ...traces.get(trace.id), ...trace });
      for (const span of parsed.data.spans ?? []) spans.set(`${span.traceId}/${span.id}`, span);
      for (const score of parsed.data.scores ?? []) scores.set(score.id ?? nextId("scr"), score);
      return json(200, { traces: parsed.data.traces?.length ?? 0, spans: parsed.data.spans?.length ?? 0, scores: parsed.data.scores?.length ?? 0 });
    }
    const feedbackResponse = feedbackStore.route(method, path, body);
    if (feedbackResponse) return json(feedbackResponse.status, feedbackResponse.body);
    if (method === "GET" && path.startsWith("/v1/agent-workflows")) return json(200, { workflows: [] });
    if (method === "POST" && path === "/v1/worker/claim") {
      const limit = (body as { limit?: number } | undefined)?.limit ?? 1;
      return json(200, { runs: runs.splice(0, limit) });
    }
    if (method === "POST" && /^\/v1\/worker\/runs\/[^/]+\/(complete|heartbeat)$/u.test(path)) return json(200, { ok: true });
    if (method === "POST" && path === "/v1/memory/layers/load") return memoryLoad(isPlainRecord(body) ? body : {});
    if (method === "POST" && path === "/v1/memory/store") return memoryStore(isPlainRecord(body) ? body : {});
    if ((method === "GET" || method === "DELETE") && url.pathname.startsWith("/v1/memory/person")) return memoryPerson(method, url);
    return json(404, { error: { code: "not_found", message: `testLittleDB has no route for ${method} ${path}` } });
  };

  const db = createLittleDB({
    onError: () => {},
    ...clientOptions,
    url: "http://littledb.test",
    apiKey: "ldb_test",
    fetch: fetchImpl,
  });

  return {
    db,
    connect: (connectOptions = {}) =>
      createLittleDB({ onError: () => {}, ...clientOptions, ...connectOptions, url: "http://littledb.test", apiKey: "ldb_test", fetch: fetchImpl }),
    setLive(ref, content) {
      const subject = subjectOf(ref);
      const version = addVersion(subject, content, "approved", "test");
      makeLive(subject, version);
      return version.id;
    },
    startTrial(ref, content, share = 1) {
      const subject = subjectOf(ref);
      const version = addVersion(subject, content, "trial", "test");
      subject.trial = { id: nextId("trl"), versionId: version.id, share };
      return version.id;
    },
    stopTrial(ref) {
      const subject = subjectOf(ref);
      const candidate = subject.trial === null ? undefined : byId(subject, subject.trial.versionId);
      if (candidate?.status === "trial") candidate.status = "draft";
      subject.trial = null;
    },
    rollback(ref) {
      const subject = subjectOf(ref);
      const current = byId(subject, subject.liveId);
      if (current === undefined) return;
      const previous = [...subject.versions].reverse().find((v) => v.status === "retired");
      current.status = "rejected";
      subject.liveId = null;
      if (previous !== undefined) makeLive(subject, previous);
    },
    versions: (ref) => subjects.get(ref)?.versions ?? [],
    codeProposals: (ref) => subjects.get(ref)?.codeProposals ?? [],
    schemaOf: (ref) => subjects.get(ref)?.schema,
    setDown(value) {
      down = value;
    },
    queueRun(run) {
      runs.push({ tools: "live", attempt: 1, ...run });
    },
    traces,
    plans: planStore.plans,
    spansOf: (traceId) => [...spans.values()].filter((span) => span.traceId === traceId),
    scores,
    outcomes: outcomeStore.outcomes,
    requests,
    memory: {
      defineKey(name) {
        memoryKeys.add(name);
      },
      defineLayer(layer) {
        const keys = [...new Set(layer.keys ?? [])];
        if (memorySpaces.has(layer.slug) || keys.some((key) => !memoryKeys.has(key))) {
          throw new Error("testLittleDB: memory layer already exists or uses an undefined key.");
        }
        memorySpaces.set(layer.slug, { ...layer, keys, review: layer.review ?? "none", id: nextId("msp"), copies: new Map() });
      },
      attach(subject, ...layers) {
        layers.forEach(spaceOf);
        memoryAttachments.set(normalizedSubject(subject), layers);
      },
      files(slug, keys = {}) {
        const space = spaceOf(slug);
        const files = space.copies.get(partition(space, keys))?.files;
        return Object.fromEntries([...(files ?? [])].map(([path, file]) => [path, file.content]));
      },
      waiting: () => memoryChanges.filter((c) => c.status === "waiting"),
      changes: memoryChanges,
      approve: (changeId) => decide(changeId, "approved"),
      reject: (changeId) => decide(changeId, "rejected"),
      setReview(space, review) {
        spaceOf(space).review = review;
      },
      put(space, path, content, keys = {}) {
        applyEdits(copyOf(spaceOf(space), keys), [{ path, op: "put", content }]);
      },
    },
  };
}

/** Apply the server's note budget when deriving the fake's snapshot identity. */
function cutMemoryNote(order: readonly string[], files: Readonly<Record<string, string>>, budget: number): string[] {
  let bytes = Buffer.byteLength("Files (one line each):");
  for (const [i, path] of order.entries()) {
    const summary = testMemorySummary(files[path]!);
    bytes += Buffer.byteLength(summary === undefined ? `- ${path}` : `- ${path}: ${summary}`) + 1;
    if (bytes > budget) return order.slice(i);
  }
  return [];
}

function testMemorySummary(text: string): string | undefined {
  if (text.includes("\u0000")) return undefined;
  const normalized = text.replace(/^﻿/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized);
  const body = match ? normalized.slice(match[0].length) : normalized;
  let description: string | undefined;
  if (match) {
    const line = /^description:[ \t]*(.*)$/m.exec(match[1] ?? "")?.[1]?.trim();
    if (line) {
      if (line.length >= 2 && line.startsWith('"') && line.endsWith('"')) {
        try {
          description = JSON.parse(line) as string;
        } catch {
          description = line.slice(1, -1);
        }
      } else if (line.length >= 2 && line.startsWith("'") && line.endsWith("'")) description = line.slice(1, -1).replace(/''/g, "'");
      else if (!["|", ">", "|-", ">-"].includes(line)) description = line;
    }
  }
  const source = description ?? body.replace(/^#{1,6}[ \t]+/gm, "");
  const one = source.replace(/\s+/g, " ").trim();
  if (one.length === 0) return undefined;
  return one.length <= 600 ? one : `${one.slice(0, 600)}…`;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
