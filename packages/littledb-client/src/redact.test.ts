import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLittleDB, littleDBFromEnv } from "./client.js";
import { CompleteRunSchema, FeedbackRequestSchema, OutcomeRequestSchema, ScoreSchema, SpanSchema, TraceSchema, type ClaimedRun } from "./contract.js";
import { createExporter } from "./exporter.js";
import { createTransport } from "./http.js";
import { admitRedacted, REDACTION_FIELDS, RedactionError, redactStrings, type Redact, type RedactItem, type RedactStringContext } from "./redact.js";
import { testLittleDB } from "./testing.js";
import { fakeLittleDB } from "./test/fake-littledb.js";

const secret = "A123456789";
const mask = redactStrings(text => text.replaceAll(secret, "[id]"));
const at = "2026-11-16T00:00:00.000Z";
type Kind = RedactItem["kind"];
const schemas = { trace: TraceSchema, span: SpanSchema, score: ScoreSchema, feedback: FeedbackRequestSchema, outcome: OutcomeRequestSchema, run: CompleteRunSchema };
const fixtures = {
  trace: { id: "t", name: "turn", kind: "custom", status: "ok", harness: "h", workflow: "w", workflowOrigin: "code", versionId: "v", sessionId: "s", userId: "u", environment: "development", experimentId: "e", datasetItemId: "d", startTime: at, endTime: at, input: secret, output: { [secret]: secret, number: 123 }, metadata: { nested: [secret] }, tags: ["tag"], trigger: { kind: "message", source: "mail", from: secret, label: secret, sessionId: "s", turnId: "turn", toolCallId: "call", runId: "r" }, compute: { tier: "tier-0", provider: "local", instanceType: "small", vcpu: 1, memoryGiB: 1, activeMs: 1, awakeMs: 1, vcpuSeconds: 1, costUsd: 1 }, parentTraceId: "parent", parentSpanId: "parent-span" },
  span: { traceId: "t", id: "sp", parentId: "p", name: "tool", type: "tool", status: "error", startTime: at, endTime: at, model: "model", provider: "test", input: secret, output: [secret], attributes: { [secret]: secret }, error: { message: secret, type: "Error" }, usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 1 }, costUsd: 1 },
  score: { id: "sc", traceId: "t", spanId: "sp", name: "quality", value: 1, label: "good", comment: secret, source: "app", metadata: { [secret]: secret } },
  feedback: { traceId: "t", sessionId: "s", spanId: "sp", userId: "u", id: "fb", revision: 1, name: "quality", thumbs: "up", rating: { value: 4, scale: 5 }, comment: secret, survey: "survey", answers: [{ question: "bool", value: true }, { question: "scale", value: 4, scale: 5 }, { question: "choice", choice: "yes" }, { question: "text", text: secret }], selection: { quote: secret, prefix: secret, suffix: secret, start: 0, end: 10, path: "/reply", ref: "part" }, tags: ["tag"], expected: secret, role: "member", metadata: { [secret]: secret } },
  outcome: { traceId: null, sessionId: "s", id: "out", revision: 1, name: "resolved", value: 1, label: secret, amount: 5, currency: "USD", occurredAt: at, final: false, metadata: { [secret]: secret } },
  run: { workerId: "w", attempt: 2, traceId: "t", output: { [secret]: secret }, error: secret, scores: [{ name: "ok", value: 1, label: "yes", comment: secret }, { name: "other", value: 0, comment: secret }], toolStubs: { stubbedToolCalls: 1, unmarkedTools: ["fixture/tool"] } },
} as const;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const valueOf = (kind: Kind) => clone(fixtures[kind]) as unknown as Record<string, unknown>;
const claimed = (): ClaimedRun => ({ runId: "r", experimentId: "e", traceId: "t", repetition: 0, tools: "live", attempt: 2, leaseUntil: at, subject: null, version: null, item: null });
const safeError = (error: unknown) => {
  expect(error).toBeInstanceOf(RedactionError);
  expect(String(error)).not.toContain(secret);
  expect(JSON.stringify(error)).not.toContain(secret);
  expect((error as Error).cause).toBeUndefined();
};
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// Enumerate the real Zod contract (including every union variant), independently of the table.
function schemaPaths(schema: z.ZodType, prefix = ""): string[] {
  const def = schema._zod.def as unknown as { type: string; innerType?: z.ZodType; shape?: Record<string, z.ZodType>; options?: z.ZodType[]; element?: z.ZodType };
  if (def.innerType) return schemaPaths(def.innerType, prefix);
  if (def.type === "union") return [...new Set(def.options!.flatMap(option => schemaPaths(option, prefix)))];
  if (def.type === "array") return schemaPaths(def.element!, `${prefix}[]`);
  if (def.type !== "object") return [];
  return Object.entries(def.shape!).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return [path, ...schemaPaths(child, path)];
  });
}
function rulePaths(rule: unknown, prefix = ""): string[] {
  if (Array.isArray(rule)) return rulePaths(rule[0], `${prefix}[]`);
  if (typeof rule !== "object" || rule === null) return [];
  return Object.entries(rule).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return [path, ...rulePaths(child, path)];
  });
}
type Target = { path: (string | number)[]; content: boolean };
function targets(rule: unknown, data: unknown, path: Target["path"] = []): Target[] {
  if (Array.isArray(rule)) return (data as unknown[]).flatMap((entry, index) => targets(rule[0], entry, [...path, index]));
  if (rule === null || typeof rule !== "object") return [];
  return Object.entries(rule).flatMap(([key, child]) => {
    const next = [...path, key];
    const entry = (data as Record<string, unknown>)[key];
    return [{ path: next, content: child === "content" }, ...(entry === undefined ? [] : targets(child, entry, next))];
  });
}
function parent(data: unknown, path: Target["path"]): [Record<string, unknown>, string] {
  let value = data as Record<string, unknown>;
  for (const key of path.slice(0, -1)) value = value[key] as Record<string, unknown>;
  return [value, String(path.at(-1))];
}

describe("schema classification and content-only admission", () => {
  it("classifies exactly all 128 real schema paths, including all nested variants", () => {
    const counts: number[] = [];
    for (const kind of Object.keys(schemas) as Kind[]) {
      const paths = [...new Set(schemaPaths(schemas[kind]))].sort();
      expect(rulePaths(REDACTION_FIELDS[kind]).sort()).toEqual(paths);
      counts.push(paths.length);
    }
    expect(counts).toEqual([40, 23, 9, 32, 12, 13]);
    expect(counts.reduce((a, b) => a + b)).toBe(129);
  });
  for (const kind of Object.keys(schemas) as Kind[]) {
    it(`${kind}: masks all content strings and keys, preserves all structure/numbers`, () => {
      const value = admitRedacted(kind, fixtures[kind], mask);
      expect(JSON.stringify(value)).not.toContain(secret);
      expect(schemas[kind].safeParse(value).success).toBe(true);
      expect(admitRedacted(kind, fixtures[kind], ({ value }) => value)).toEqual(fixtures[kind]);
    });
    for (const target of targets(REDACTION_FIELDS[kind], fixtures[kind]).filter(target => !target.content)) {
      for (const operation of ["change", "remove", "add"] as const) {
        const before = valueOf(kind);
        const [owner, key] = parent(before, target.path);
        if (!(key in owner)) continue; // Field exists in another discriminated answer variant.
        const original = owner[key];
        if (operation === "add") delete owner[key];
        if (!schemas[kind].safeParse(before).success) continue; // Only absent optional fields can be added.
        it(`${kind}.${target.path.join(".")}: refuses structure ${operation}`, () => {
          expect(() => admitRedacted(kind, before, ({ value }) => {
            const [out, field] = parent(value, target.path);
            if (operation === "remove") delete out[field];
            else if (operation === "add") out[field] = original;
            else out[field] = typeof original === "string" ? "changed" : typeof original === "number" ? original + 1 : typeof original === "boolean" ? !original : original === null ? "changed" : null;
            return value;
          })).toThrow(RedactionError);
        });
      }
    }
    it(`${kind}: projects unknown incoming schema fields and rejects new unknown output fields`, () => {
      let seen: unknown;
      const value = admitRedacted(kind, { ...fixtures[kind], unknown: secret }, item => { seen = item.value; return item.value; });
      expect(seen).not.toHaveProperty("unknown"); expect(value).not.toHaveProperty("unknown");
      expect(() => admitRedacted(kind, fixtures[kind], ({ value }) => ({ ...value, unknown: secret }))).toThrow(RedactionError);
    });
  }
  it("refuses answer/score entry removal and order changes", () => {
    for (const kind of ["feedback", "run"] as const) for (const operation of ["pop", "reverse"] as const) {
      expect(() => admitRedacted(kind, fixtures[kind], ({ value }) => {
        const rows = (value as Record<string, unknown>)[kind === "feedback" ? "answers" : "scores"] as unknown[];
        rows[operation](); return value;
      })).toThrow(RedactionError);
    }
  });
});

it("redacts reasoning and invalid tool-call content while preserving reasoning usage", async () => {
  const onError = vi.fn();
  const visit = vi.fn((text: string, _context: RedactStringContext) => text.replaceAll(secret, "[id]"));
  const t = testLittleDB({ redact: redactStrings(visit), onError });
  const tracer = t.db.harnessTracer({ harness: "reasoning-redaction" });
  const event = { sessionId: "s", turnId: "turn", timestamp: at };

  await tracer.onEvent({
    ...event,
    type: "harness.model.responded",
    metadata: {
      stepNumber: 1,
      text: `Reply about ${secret}`,
      reasoning: `Reasoning about ${secret}`,
      usage: { outputTokens: 6, outputTokenDetails: { reasoningTokens: 2 } },
      toolCalls: [{
        toolName: "lookup", toolCallId: "invalid", invalid: true, input: { query: secret },
        error: { name: "AI_InvalidToolInputError", message: `Invalid input ${secret}` },
      }],
    },
  });
  await tracer.onEvent({ ...event, type: "harness.session.completed" });
  await t.db.shutdown();

  const spans = t.spansOf(tracer.traceIdFor("s")!);
  expect(spans.find((span) => span.type === "llm")).toMatchObject({
    output: { text: "Reply about [id]", reasoning: "Reasoning about [id]", toolCalls: [
      { toolName: "lookup", invalid: true, input: { query: "[id]" } },
    ] },
    usage: { outputTokens: 6, reasoningTokens: 2 },
  });
  expect(spans.find((span) => span.type === "tool")).toMatchObject({
    status: "error",
    input: { query: "[id]" },
    error: { message: "Invalid input [id]", type: "InvalidToolInputError" },
    attributes: { invalidToolCall: "invalid_input" },
  });
  expect(visit).toHaveBeenCalledWith("invalid_input", { kind: "span", path: ["attributes", "invalidToolCall"], key: false });
  expect(JSON.stringify(t.requests)).not.toContain(secret);
  expect(onError).not.toHaveBeenCalled();
});

const failures: { label: string; hook: Redact }[] = [
  { label: "threw", hook: () => { throw new Error(secret); } },
  { label: "async", hook: (() => Promise.reject(new Error(secret))) as unknown as Redact },
  { label: "thenable", hook: (() => ({ then() { throw new Error("must not execute"); } })) as unknown as Redact },
  { label: "invalid", hook: item => ({ ...item.value, [item.kind === "run" ? "error" : item.kind === "feedback" ? "comment" : item.kind === "span" ? "attributes" : "metadata"]: item.kind === "feedback" ? "" : 42 }) },
  { label: "changed", hook: item => ({ ...item.value, [item.kind === "run" ? "workerId" : item.kind === "feedback" ? "sessionId" : "id"]: "other" }) },
  ...["toJSON", "getter", "function", "symbol", "bigint", "nan", "class", "cycle"].map(label => ({ label, hook: (({ kind, value }: RedactItem) => {
    let bad: unknown;
    if (label === "toJSON") bad = { toJSON: () => secret };
    if (label === "getter") bad = Object.defineProperty({}, "value", { enumerable: true, get() { throw new Error(secret); } });
    if (label === "function") bad = { value: () => secret };
    if (label === "symbol") bad = Symbol(secret);
    if (label === "bigint") bad = BigInt(1);
    if (label === "nan") bad = NaN;
    if (label === "class") bad = new Date();
    if (label === "cycle") { bad = {}; (bad as Record<string, unknown>).self = bad; }
    return { ...value, ...("workerId" in value ? { output: bad } : kind === "outcome" || "comment" in value ? { metadata: { bad } } : { input: bad }) };
  }) as Redact })),
  { label: "key_collision", hook: item => {
    const key = item.kind === "run" ? "output" : item.kind === "span" ? "attributes" : "metadata";
    return redactStrings(() => "same")({ ...item, value: { ...item.value, [key]: { one: secret, two: secret } } } as RedactItem);
  } },
  { label: "non-string helper", hook: redactStrings((() => 4) as never) },
];

const expectedReason = (label: string) => label === "thenable" ? "async" : label === "non-string helper" ? "invalid" : ["threw", "async", "invalid", "changed", "key_collision"].includes(label) ? label : "not_json";

describe("caller validation before redaction", () => {
  for (const enabled of [false, true]) {
    it(`preserves the invalid span Error and ingest operation (redact: ${enabled})`, async () => {
      const hook = vi.fn(mask);
      const onError = vi.fn();
      const t = testLittleDB({ ...(enabled ? { redact: hook } : {}), onError });
      t.db.ingest({ spans: [{ traceId: "t", id: "sp", startTime: at } as never] });
      await t.db.shutdown();
      expect(onError).toHaveBeenCalledTimes(1);
      const [error, context] = onError.mock.calls[0]!;
      expect(error.constructor).toBe(Error);
      expect(error.message).toBe("Dropped an invalid span: name Invalid input: expected string, received undefined");
      expect(context).toEqual({ operation: "ingest" });
      expect(t.db.stats()).toEqual({ queued: 0, sent: 0, dropped: 1 });
      expect(t.requests).toEqual([]);
      expect(hook).not.toHaveBeenCalled();
    });
    for (const { input, message } of [
      { input: { traceId: "t" }, message: "Invalid feedback: Feedback needs thumbs, a rating, a comment, answers or an action." },
      { input: { traceId: "t", comment: "x".repeat(4001) }, message: "Invalid feedback: comment: Too big: expected string to have <=4000 characters" },
    ]) {
      it(`preserves ${message} (redact: ${enabled})`, async () => {
        const hook = vi.fn(mask);
        const onError = vi.fn();
        const t = testLittleDB({ ...(enabled ? { redact: hook } : {}), onError });
        const error: unknown = await t.db.feedback(input).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).constructor).toBe(TypeError);
        expect((error as Error).message).toBe(message);
        expect(onError).not.toHaveBeenCalled();
        expect(hook).not.toHaveBeenCalled();
        expect(t.requests).toEqual([]);
        await t.db.shutdown();
      });
    }
  }
  for (const comment of ["", "x".repeat(4001)]) {
    it(`still withholds a hook result with a ${comment.length}-character comment`, async () => {
      const t = testLittleDB({ redact: ({ value }) => ({ ...value, comment }) });
      const error: unknown = await t.db.feedback({ traceId: "t", comment: secret }).catch((error: unknown) => error);
      safeError(error);
      expect((error as RedactionError).reason).toBe("invalid");
      expect(t.requests).toEqual([]);
      await t.db.shutdown();
    });
  }
  it("withholds a throwing feedback accessor without exposing its error or flushing", async () => {
    const hook = vi.fn(mask);
    const t = testLittleDB({ redact: hook });
    t.db.ingest({ traces: [{ id: "t", sessionId: "s", startTime: at, input: secret }] });
    hook.mockClear();
    const metadata = Object.defineProperty({}, "text", { enumerable: true, get() { throw new Error(secret); } });
    const error: unknown = await t.db.feedback({ sessionId: "s", comment: secret, metadata }).catch((error: unknown) => error);
    safeError(error);
    expect((error as RedactionError).reason).toBe("not_json");
    expect(hook).not.toHaveBeenCalled();
    expect(t.requests).toEqual([]);
    await t.db.shutdown();
    expect(JSON.stringify(t.requests)).not.toContain(secret);
  });
});

describe("all outbound kinds fail closed", () => {
  for (const { label, hook } of failures) for (const kind of Object.keys(schemas) as Kind[]) {
    it(`${kind}: withholds ${label}, reports no content and leaves a neighboring item sendable`, async () => {
      const fake = fakeLittleDB();
      const onError = vi.fn();
      const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError, redact: item => item.kind === kind ? hook(item) : mask(item), flushIntervalMs: 60_000 });
      if (kind === "trace") db.ingest({ traces: [fixtures.trace as never] });
      if (kind === "span") db.ingest({ spans: [fixtures.span as never] });
      if (kind === "score") db.ingest({ scores: [fixtures.score as never] });
      if (kind === "feedback") {
        const error = await db.feedback(fixtures.feedback as never).catch((error: unknown) => error);
        safeError(error);
        expect((error as RedactionError).reason).toBe(expectedReason(label));
        expect(fake.requests).toHaveLength(0);
      }
      if (kind === "outcome") {
        const error: unknown = await db.outcome(fixtures.outcome).catch((error: unknown) => error);
        expect(error).toMatchObject({ name: "LittleDBError", code: "redaction", details: { reason: expectedReason(label) } });
        expect(String(error)).not.toContain(secret);
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(fake.requests).toHaveLength(0);
        expect(onError).not.toHaveBeenCalled();
      }
      if (kind === "run") {
        fake.pendingRuns.push(claimed());
        const summary = await db.evalWorker({ subjects: ["harness:test"], workerId: "w", run: async () => ({ output: { [secret]: secret, other: secret }, scores: [{ name: "s", value: 1, comment: secret }] }) }).runOnce();
        expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
        expect(fake.completions[0]?.body).toEqual({ workerId: "w", attempt: 2, traceId: "t", error: "LittleDB withheld this run because redaction failed." });
      }
      if (kind !== "feedback" && kind !== "outcome") {
        expect(onError).toHaveBeenCalledWith(expect.any(RedactionError), { operation: "redact" });
        onError.mock.calls.forEach(([error]) => { safeError(error); expect((error as RedactionError).reason).toBe(expectedReason(label)); });
      }
      const neighbor = kind === "trace" ? "span" : "trace";
      db.ingest(neighbor === "span" ? { spans: [{ traceId: "safe", id: "safe", name: "safe", startTime: at, input: secret }] } : { traces: [{ id: "safe", startTime: at, input: secret }] });
      await db.shutdown();
      expect(JSON.stringify(fake.requests)).not.toContain(secret);
      expect(fake.requests.some(request => request.path === "/v1/ingest")).toBe(true);
      if (["trace", "span", "score"].includes(kind)) expect(db.stats().dropped).toBe(1);
    });
  }
});

it("snapshots caller/hook aliases, Date/toJSON once, and identical merged retry bytes", async () => {
  const fake = fakeLittleDB(); let first = true;
  const input = { text: secret }; const retained: unknown[] = [];
  const toJSON = vi.fn(() => ({ text: secret, date: new Date("2026-01-01T00:00:00Z") }));
  const hook: Redact = item => { const value = mask(item); retained.push(value); return value; };
  const exporter = createExporter({ transport: createTransport({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch }), redact: hook, onError: () => {}, sleep: async () => {} });
  fake.override(request => {
    if (request.path !== "/v1/ingest") return;
    (retained[0] as { input: unknown }).input = secret; input.text = "later secret";
    if (first) { first = false; return { status: 503, body: {} }; }
  });
  exporter.enqueue({ traces: [{ id: "t", startTime: at, input, metadata: { custom: { toJSON } } }, { id: "t", startTime: at, output: secret }] });
  input.text = secret + " caller mutation";
  await exporter.shutdown();
  expect(toJSON).toHaveBeenCalledTimes(1);
  const requests = fake.requests.filter(request => request.path === "/v1/ingest");
  expect(requests).toHaveLength(2); expect(requests[0]?.body).toEqual(requests[1]?.body);
  expect(JSON.stringify(requests)).not.toContain(secret);
  expect(fake.traces.get("t")).toMatchObject({ input: { text: "[id]" }, output: "[id]", metadata: { custom: { text: "[id]", date: "2026-01-01T00:00:00.000Z" } } });
});

it("withholds incoming serialization failures per item without stopping its batch", async () => {
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const throwing = { toJSON() { throw new Error(secret); } };
  const getter = Object.defineProperty({}, "x", { enumerable: true, get() { throw new Error(secret); } });
  const onError = vi.fn(); const t = testLittleDB({ redact: mask, onError });
  t.db.ingest({ traces: [cycle, BigInt(1), throwing, getter].map((input, index) => ({ id: `bad${index}`, startTime: at, input })).concat([{ id: "good", startTime: at, input: secret }]) });
  await t.db.shutdown(); expect(t.db.stats()).toEqual({ sent: 1, dropped: 4, queued: 0 });
  onError.mock.calls.forEach(([error]) => safeError(error));
  expect(JSON.stringify(t.requests)).not.toContain(secret); expect(t.traces.get("good")?.input).toBe("[id]");
});

it("admits session-only feedback before flush and rejects bad hooks before flushing", async () => {
  const fake = fakeLittleDB(); let release = () => {}; const wait = new Promise<void>(resolve => { release = resolve; });
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: async (...args) => { if (String(args[0]).endsWith("/ingest")) await wait; return fake.fetch(...args); }, redact: mask });
  db.ingest({ traces: [{ id: "t", sessionId: "s", startTime: at }] });
  const input = { sessionId: "s", spanId: "sp", comment: secret, metadata: { note: secret } };
  const pending = db.feedback(input); input.sessionId = "other"; input.spanId = "other"; input.metadata.note = "later";
  release(); await pending; await db.shutdown();
  expect(fake.requests.find(request => request.path === "/v1/feedback")?.body).toEqual({ sessionId: "s", spanId: "sp", comment: "[id]", metadata: { note: "[id]" } });
  const broken = testLittleDB({ redact: () => { throw new Error(secret); } });
  await expect(broken.db.feedback({ sessionId: "s", comment: secret })).rejects.toBeInstanceOf(RedactionError);
  expect(broken.requests).toEqual([]); await broken.db.shutdown();
});

it("covers direct score, feedback handler, outcomeSink and testLittleDB/connect/fromEnv", async () => {
  const t = testLittleDB({ redact: mask });
  t.db.ingest({ traces: [{ id: "t", startTime: at, sessionId: "s", output: secret }] });
  t.db.score({ traceId: "t", name: "quality", value: 1, comment: secret, metadata: { [secret]: secret } });
  await t.db.flush(); // With both traceId and sessionId, the service checks the stored trace.
  await t.db.feedback(fixtures.feedback as never);
  expect(JSON.stringify([...t.scores.values()])).not.toContain(secret);
  const handler = t.db.feedbackHandler({ authorize: () => ({ userId: "u" }) });
  const response = await handler(new Request("http://app.test/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fixtures.feedback) }));
  expect(response.status).toBe(201);
  expect(await t.db.outcomeSink().deliver({ eventId: "event", sessionId: "s", turnId: "turn", status: "success", detail: secret, metadata: { [secret]: secret } })).toEqual({ ok: true });
  const connection = t.connect(); connection.ingest({ traces: [{ id: "connected", startTime: at, input: secret }] }); await connection.shutdown();
  await t.db.shutdown(); expect(JSON.stringify(t.requests)).not.toContain(secret); expect(JSON.stringify([...t.traces.values()])).not.toContain(secret);
  const envFake = fakeLittleDB();
  const online = littleDBFromEnv({ redact: mask, fetch: envFake.fetch }, { LITTLEDB_URL: "http://littledb.test", LITTLEDB_API_KEY: "ldb_test" });
  online.ingest({ traces: [{ id: "env", startTime: at, input: secret }] }); await online.shutdown();
  expect(JSON.stringify(t.requests)).not.toContain(secret);
  const hook = vi.fn(mask); const offline = littleDBFromEnv({ redact: hook }, {});
  offline.ingest({ traces: [{ id: "offline", startTime: at, input: secret }] }); await offline.feedback({ traceId: "t", comment: secret }); await offline.shutdown(); expect(hook).not.toHaveBeenCalled();
});

it("retries owned completion bytes once per hook, including masked thrown run messages", async () => {
  const fake = fakeLittleDB(); fake.pendingRuns.push(claimed()); const output = { text: secret }; const onError = vi.fn();
  let held: unknown; let attempts = 0;
  const hook = vi.fn<Redact>(item => { const value = mask(item); if (item.kind === "run") held = value; return value; });
  fake.override(request => {
    if (!request.path.endsWith("/complete")) return;
    output.text = "later"; (held as { output: unknown }).output = secret;
    if (++attempts === 1) return { status: 503, body: {} };
  });
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, redact: hook, onError });
  expect(await db.evalWorker({ subjects: ["harness:test"], workerId: "w", run: async () => ({ output, scores: [{ name: "quality", value: 1, comment: secret }] }) }).runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
  const requests = fake.requests.filter(request => request.path.endsWith("/complete")); expect(requests).toHaveLength(2); expect(requests[0]?.body).toEqual(requests[1]?.body); expect(hook.mock.calls.filter(([item]) => item.kind === "run")).toHaveLength(1);
  fake.override(() => undefined); fake.pendingRuns.push({ ...claimed(), runId: "failed" });
  expect(await db.evalWorker({ subjects: ["harness:test"], run: async () => { throw new Error(secret); } }).runOnce()).toMatchObject({ failed: 1 });
  expect(JSON.stringify(fake.requests)).not.toContain(secret); await db.shutdown();
});

it("never adopts an arbitrary thenable and suppresses native rejected async hooks", async () => {
  const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
  try {
    const then = vi.fn();
    expect(() => admitRedacted("trace", fixtures.trace, (() => ({ then })) as unknown as Redact)).toThrow(RedactionError);
    expect(then).not.toHaveBeenCalled();
    expect(() => admitRedacted("trace", fixtures.trace, (async () => { throw new Error(secret); }) as unknown as Redact)).toThrow(RedactionError);
    await new Promise(resolve => setImmediate(resolve)); expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", unhandled); }
});

it("supports stable key replacements and explicit key exclusion, guarding standalone exotic/cyclic helper input", () => {
  expect(admitRedacted("trace", fixtures.trace, redactStrings((text, { key }) => key ? text : text.replaceAll(secret, "[id]")))).toMatchObject({ output: { [secret]: "[id]", number: 123 } });
  const paths: unknown[] = [];
  admitRedacted("trace", fixtures.trace, redactStrings((text, context) => { paths.push(context); return text; }));
  expect(paths).toContainEqual({ kind: "trace", path: ["output", secret], key: true });
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  for (const input of [cycle, new Date()]) expect(() => mask({ kind: "trace", value: { id: "t", startTime: at, input } })).toThrow();
});

it("does not trust user-created RedactionError diagnostics or accessors", async () => {
  const fake = fakeLittleDB(); const onError = vi.fn();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError, redact: mask });
  const input = Object.defineProperty({}, "toJSON", { get() { throw new RedactionError("trace", secret as never, secret); } });
  db.ingest({ traces: [{ id: "t", startTime: at, input }] }); await db.shutdown();
  onError.mock.calls.forEach(([error]) => safeError(error)); expect(fake.requests).toEqual([]);
  const returned = Object.defineProperty({}, "then", { get() { throw new RedactionError("trace", secret as never, secret); } });
  for (const hook of [() => { throw new RedactionError("trace", secret as never, secret); }, () => returned]) {
    try { admitRedacted("trace", fixtures.trace, hook as Redact); throw new Error("expected failure"); } catch (error) { safeError(error); }
  }
});

it("suppresses rejected promises from an incorrectly async string callback", async () => {
  const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
  try {
    expect(() => admitRedacted("trace", fixtures.trace, redactStrings((async () => { throw new Error(secret); }) as never))).toThrow(RedactionError);
    await new Promise(resolve => setImmediate(resolve)); expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", unhandled); }
});

it("withholds worker result getters and cannot confuse withholding with lost lease", async () => {
  const fake = fakeLittleDB(); fake.pendingRuns.push(claimed()); const onError = vi.fn(); let signal: AbortSignal | undefined;
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError, redact: mask });
  expect(await db.evalWorker({ subjects: ["harness:test"], workerId: "w", run: async run => {
    signal = run.signal;
    return Object.defineProperty({}, "output", { get() { throw new Error(secret); } });
  } }).runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
  expect(signal?.aborted).toBe(false); expect(fake.completions[0]?.body).toEqual({ workerId: "w", attempt: 2, traceId: "t", error: "LittleDB withheld this run because redaction failed." });
  onError.mock.calls.forEach(([error]) => safeError(error)); expect(JSON.stringify(fake.requests)).not.toContain(secret); await db.shutdown();
});

it("never inspects arbitrary thrown objects and keeps default console reporting content-free", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fake = fakeLittleDB();
  const thrown = new Proxy({}, { getPrototypeOf() { throw new Error(secret); }, get() { throw new Error(secret); } });
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, redact: () => { throw thrown; } });
  db.ingest({ traces: [{ id: "t", startTime: at, input: secret }] }); await db.shutdown();
  expect(db.stats().dropped).toBe(1); expect(fake.requests).toEqual([]);
  expect(warn).toHaveBeenCalled(); expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
});

it("admits score metadata getters at the boundary and allows inert content keys named toJSON", async () => {
  const onError = vi.fn(); const t = testLittleDB({ redact: mask, onError });
  const metadata = Object.defineProperty({}, "text", { enumerable: true, get() { throw new Error(secret); } });
  t.db.score({ traceId: "t", name: "quality", value: 1, metadata });
  await t.db.shutdown(); expect(t.db.stats().dropped).toBe(1); expect(t.requests).toEqual([]);
  onError.mock.calls.forEach(([error]) => safeError(error));
  expect(admitRedacted("trace", { id: "t", startTime: at, input: { toJSON: secret } }, mask)).toMatchObject({ input: { toJSON: "[id]" } });
});

it("retries withheld completions with the same claim, without running the hook again", async () => {
  const fake = fakeLittleDB(); fake.pendingRuns.push(claimed()); let attempts = 0; let signal: AbortSignal | undefined;
  fake.override(request => request.path.endsWith("/complete") && ++attempts === 1 ? { status: 503, body: {} } : undefined);
  const hook = vi.fn<Redact>(() => { throw new Error(secret); });
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, redact: hook, onError: () => {} });
  expect(await db.evalWorker({ subjects: ["harness:test"], workerId: "w", run: async run => { signal = run.signal; return { output: secret }; } }).runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
  const requests = fake.requests.filter(request => request.path.endsWith("/complete")); expect(requests).toHaveLength(2); expect(requests[0]?.body).toEqual(requests[1]?.body);
  expect(hook).toHaveBeenCalledTimes(1); expect(signal?.aborted).toBe(false); expect(JSON.stringify(requests)).not.toContain(secret); await db.shutdown();
});

it("discards native promise fulfillment without adopting a subsequently added thenable", async () => {
  const payload = {};
  const promise = Promise.resolve(payload);
  const getThen = vi.fn(() => { throw new Error(secret); });
  Object.defineProperty(payload, "then", { get: getThen });
  expect(() => admitRedacted("trace", fixtures.trace, (() => promise) as unknown as Redact)).toThrow(RedactionError);
  await new Promise(resolve => setImmediate(resolve));
  expect(getThen).not.toHaveBeenCalled();
});
