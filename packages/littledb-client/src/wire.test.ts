import { createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { createLittleDB, littleDBFromEnv, scoreId, type LittleDB, type LittleDBOptions } from "./client.js";
import * as contract from "./contract.js";
import { feedbackId } from "./feedback.js";
import { LittleDBError } from "./http.js";
import { checkOutcome, outcomeId, type OutcomeInput } from "./index.js";
import { signUserToken, type SignUserTokenOptions } from "./agents/server/index.js";
import { generateWireRedaction } from "./test/wire-redaction.js";
import { generateWireSchemas, schemaDirectory, wireSchemas } from "./test/wire-schemas.js";

const wire = new URL("../wire/v1/", import.meta.url);
const fixtures = new URL("fixtures/", wire);
const invalid = new URL("invalid/", fixtures);
const schemas = wireSchemas(contract);
type SchemaName = keyof typeof schemas;

type ExchangeRequest = { method: string; path: string; headers: Record<string, string>; body: unknown };
type Fixture = {
  name: string;
  description: string;
  request: ExchangeRequest;
  response: { status: number; headers: Record<string, string>; body: unknown };
  expect: { attempts: number; result: unknown; retryDelaysMs?: readonly number[] };
};
type InvalidFixture = { schema: SchemaName; body: unknown };

const readJSON = <T>(name: string, from: URL): T => JSON.parse(readFileSync(new URL(name, from), "utf8")) as T;
const fixtureFiles = (dir: URL) => readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
const url = "https://littledb.test";
const apiKey = "ldb_test_key";

const ingestCases = ["ingest-start", "ingest-finish", "score-write", "score-rewrite"] as const;
const feedbackCases = ["feedback-create", "feedback-revise", "feedback-stale", "feedback-retract"] as const;
const outcomeCases = [
  "outcome-create", "outcome-repeat", "outcome-revise", "outcome-stale",
  "outcome-batch", "outcome-retract", "outcome-trace-not-found",
] as const;
const resolveInputs = [
  ["resolve-live", { kind: "harness", slug: "test-live" }],
  ["resolve-trial", { kind: "harness", slug: "test-trial", stickyKey: "test-session" }],
  ["resolve-holdout", { kind: "harness", slug: "test-holdout", stickyKey: "test-session" }],
  ["resolve-none", { kind: "workflow", slug: "test-none" }],
  ["resolve-bootstrap", {
    kind: "harness", slug: "test-bootstrap", bootstrap: { instructions: "Test bootstrap." },
    jsonSchema: { type: "object", required: ["instructions"], properties: { instructions: { type: "string" } } },
    caller: { kind: "workflow", slug: "test-caller", step: "respond" },
  }],
] as const;
const workerCases = ["worker-claim", "worker-heartbeat", "worker-complete", "worker-empty"] as const;
const ingestErrorCases = ["error-400", "error-401", "error-429", "error-503"] as const;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function relevantHeaders(headers: Headers): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const name of ["authorization", "content-type", "retry-after"]) {
    const value = headers.get(name);
    if (value !== null) captured[name] = value;
  }
  return captured;
}

function validateBodies({ name, request, response }: Fixture): void {
  let pair: readonly [SchemaName | null, SchemaName];
  if (request.path === "/v1/ingest") {
    pair = ["ingest-batch", "ingest-result"];
    const batch = contract.IngestBatchSchema.parse(request.body);
    for (const trace of batch.traces ?? []) expect(schemas.trace.schema.safeParse(trace).success).toBe(true);
    for (const span of batch.spans ?? []) expect(schemas.span.schema.safeParse(span).success).toBe(true);
    for (const score of batch.scores ?? []) expect(schemas.score.schema.safeParse(score).success).toBe(true);
  } else if (request.path === "/v1/resolve") pair = ["resolve-request", "resolve-response"];
  else if (request.path === "/v1/feedback") pair = ["feedback-request", "feedback-result"];
  else if (request.path.startsWith("/v1/feedback/")) pair = [null, "feedback-retracted"];
  else if (request.path === "/v1/outcomes") pair = ["outcome-batch", "outcome-response"];
  else if (request.path.startsWith("/v1/outcomes/")) pair = [null, "outcome-retracted"];
  else if (request.path === "/v1/worker/claim") pair = ["claim-request", "claim-response"];
  else if (request.path.endsWith("/heartbeat")) pair = ["heartbeat-request", "heartbeat-result"];
  else if (request.path.endsWith("/complete")) pair = ["complete-run", "complete-result"];
  else throw new Error(`Missing wire schemas for ${request.path}`);
  const [requestSchema, successSchema] = pair;
  if (requestSchema === null) expect(request.body, name).toBeNull();
  else expect(() => schemas[requestSchema].schema.parse(request.body), name).not.toThrow();
  const responseSchema = response.status >= 400 ? "error" : successSchema;
  expect(() => schemas[responseSchema].schema.parse(response.body), name).not.toThrow();
  if (requestSchema === "outcome-batch") {
    for (const report of contract.OutcomeBatchSchema.parse(request.body).outcomes) {
      expect(schemas["outcome-request"].schema.safeParse(report).success).toBe(true);
    }
  }
  if (responseSchema === "outcome-response") {
    for (const receipt of contract.OutcomeResponseSchema.parse(response.body).outcomes) {
      expect(schemas["outcome-receipt"].schema.safeParse(receipt).success).toBe(true);
    }
  }
}

async function play(
  names: readonly string[],
  drive: (db: LittleDB, errors: Parameters<NonNullable<LittleDBOptions["onError"]>>[]) => Promise<readonly unknown[]>,
  errorCount = 0,
): Promise<void> {
  const unexpectedFetch = vi.fn(() => { throw new Error("Wire conformance requires a fetch stub."); });
  vi.stubGlobal("fetch", unexpectedFetch);
  const cases = names.map((name) => readJSON<Fixture>(`${name}.json`, fixtures));
  const replies = cases.flatMap((fixture) => Array.from({ length: fixture.expect.attempts }, () => fixture.response));
  const requests: ExchangeRequest[] = [];
  const requestTimes: number[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    expect(target.origin).toBe(url);
    const time = Date.now();
    const body = await request.text();
    const reply = replies[requests.length];
    requests.push({
      method: request.method, path: target.pathname + target.search,
      headers: relevantHeaders(request.headers), body: body === "" ? null : JSON.parse(body),
    });
    requestTimes.push(time);
    if (reply === undefined) throw new Error(`Unexpected request to ${target.pathname}`);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: reply.headers });
  };
  const errors: Parameters<NonNullable<LittleDBOptions["onError"]>>[] = [];
  const db = createLittleDB({ url, apiKey, fetch: fetchStub, onError: (...error) => errors.push(error) });
  let results: readonly unknown[];
  try {
    results = await drive(db, errors);
  } finally {
    await db.shutdown();
  }
  expect(unexpectedFetch).not.toHaveBeenCalled();
  expect(errors).toHaveLength(errorCount);
  expect(results).toHaveLength(cases.length);
  expect(requests).toHaveLength(replies.length);
  let offset = 0;
  for (const [index, fixture] of cases.entries()) {
    const end = offset + fixture.expect.attempts;
    expect(fixture.name).toBe(names[index]);
    for (const request of requests.slice(offset, end)) expect(request, fixture.name).toStrictEqual(fixture.request);
    if (fixture.expect.retryDelaysMs !== undefined) {
      const times = requestTimes.slice(offset, end);
      const delays = times.slice(1).map((time, index) => time - times[index]!);
      expect(delays, fixture.name).toEqual(fixture.expect.retryDelaysMs);
    }
    expect(results[index] ?? null, fixture.name).toEqual(fixture.expect.result);
    validateBodies(fixture);
    offset = end;
  }
}

test("matches the generated redaction table and vectors (pnpm wire:update)", () => {
  expect(readFileSync(new URL("redaction.json", wire), "utf8"), "Run pnpm wire:update").toBe(generateWireRedaction());
});

test("matches the generated JSON Schemas (pnpm wire:update)", () => {
  const generated = generateWireSchemas(contract);
  expect(readdirSync(schemaDirectory).sort(), "Run pnpm wire:update").toEqual([...generated.keys()].sort());
  for (const [name, json] of generated) {
    expect(readFileSync(new URL(name, schemaDirectory), "utf8"), `${name} drifted. Run pnpm wire:update.`).toBe(json);
  }
});

test("covers every exchange fixture", () => {
  const names = [...ingestCases, ...feedbackCases, ...outcomeCases, ...resolveInputs.map(([name]) => name),
    ...workerCases, ...ingestErrorCases, "error-404"];
  expect(fixtureFiles(fixtures)).toEqual(names.map((name) => `${name}.json`).sort());
});

const startTime = "2026-01-02T03:04:05.000Z";
const endTime = "2026-01-02T03:04:06.000Z";
const traceId = "trace_test_1";

test("records trace start and finish, and upserts a user score with one derived id", async () => {
  await play(ingestCases, async (db) => {
    db.ingest({
      traces: [{ id: traceId, name: "Test turn", status: "running", sessionId: "session_test_1", startTime }],
      spans: [
        { traceId, id: "span_test_root", name: "Test agent", type: "agent", startTime },
        { traceId, id: "span_test_child", parentId: "span_test_root", name: "Test lookup", type: "tool", startTime, endTime },
      ],
      scores: [{ id: "score_test_initial", traceId, name: "ready", value: 1, source: "app" }],
    });
    await db.flush();
    const started = db.stats();
    db.ingest({ traces: [{ id: traceId, startTime, endTime, status: "ok", output: "Test reply." }] });
    await db.flush();
    const finished = db.stats();

    const score = { traceId, spanId: "span_test_child", name: "helpful", source: "user" } as const;
    const first = db.score({ ...score, value: 0 });
    await db.flush();
    const written = { id: first, stats: db.stats() };
    const second = db.score({ ...score, value: 1 });
    await db.flush();
    expect(second).toBe(first);
    return [started, finished, written, { id: second, stats: db.stats() }];
  });
});

test("creates, revises, receives stale feedback and retracts it by encoded id", async () => {
  await play(feedbackCases, async (db) => {
    const id = "fb_test/reply 1";
    const target = { traceId, id, userId: "user_test_1" };
    return [
      await db.feedback({ ...target, revision: 2, thumbs: "up", tags: [" useful ", "useful", " fast"] }),
      await db.feedback({ ...target, revision: 4, thumbs: "down", comment: "Test revision." }),
      await db.feedback({ ...target, revision: 3, thumbs: "up" }),
      await db.retractFeedback(id, { revision: 5 }),
    ];
  });
});

test("sends, repeats, corrects, batches and retracts outcomes, preserving receipts and errors", async () => {
  await play(outcomeCases, async (db) => {
    const resolved = { sessionId: "sess-1", name: "resolved", value: 1 };
    const order = {
      traceId, id: "out_test/order 1", name: "order", label: "won", amount: 129.5, currency: "USD",
      occurredAt: "2026-01-02T04:04:05.123+01:00", final: false, revision: 1,
      metadata: { source: "fixture" },
    };
    const stale = { ...resolved, revision: 2 };
    return [
      await db.outcome(resolved),
      await db.outcome(resolved),
      await db.outcome({ ...resolved, value: 0, revision: 3 }),
      await db.outcome(stale),
      await db.outcomes([stale, order]),
      await db.retractOutcome(order.id, { revision: 1 }),
      await db.outcome({ traceId: "trace_test_missing", name: "resolved", value: 1 }).catch(publicError),
    ];
  });
});

test.each(resolveInputs)("%s returns the public resolution", async (name, input) => {
  await play([name], async (db) => [await db.resolve(input)]);
});

test("claims a run, heartbeats during it, completes it and reports an empty claim", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(startTime));
  await play(workerCases, async (db) => {
    let claimed: unknown;
    let heartbeat: unknown;
    const worker = db.evalWorker({
      subjects: [{ kind: "harness", slug: "test-agent" }],
      workerId: "worker_test_1",
      leaseMs: 12_000,
      safeRuns: true,
      async run({ signal, ...run }) {
        claimed = run;
        await new Promise<void>((resolve) => setTimeout(resolve, 4_500));
        heartbeat = { aborted: signal.aborted };
        return { output: "Test answer", scores: [{ name: "quality", value: 1 }], toolStubs: { stubbedToolCalls: 1, unmarkedTools: ["mock_write"] } };
      },
    });
    const completed = worker.runOnce();
    await vi.advanceTimersByTimeAsync(4_500);
    return [claimed, heartbeat, await completed, await worker.runOnce()];
  });
});

function publicError(error: unknown) {
  expect(error).toBeInstanceOf(LittleDBError);
  if (!(error instanceof LittleDBError)) throw error;
  return { status: error.status, code: error.code, retryable: error.retryable, message: error.message, details: error.details };
}

test.each(ingestErrorCases)("%s applies ingest retry and drop behavior", async (name) => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  await play([name], async (db, errors) => {
    db.ingest({ traces: [{ id: traceId, startTime }] });
    const flushed = db.flush();
    await vi.runAllTimersAsync();
    await flushed;
    const [error, info] = errors[0] ?? [];
    return [{ error: publicError(error), info, stats: db.stats() }];
  }, 1);
});

test("error-404 for a missing feedback session rejects without retrying", async () => {
  await play(["error-404"], async (db) => [
    await db.feedback({ sessionId: "session_test_missing", thumbs: "down" }).catch(publicError),
  ]);
});

test.each(fixtureFiles(invalid))("rejects the invalid body in %s", (filename) => {
  const { schema, body } = readJSON<InvalidFixture>(filename, invalid);
  expect(schemas[schema].schema.safeParse(body).success).toBe(false);
});

test.each(fixtureFiles(invalid).filter(name => name.startsWith("outcome-")))(
  "refuses %s before making any request",
  async filename => {
    const { schema, body } = readJSON<InvalidFixture>(filename, invalid);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const db = createLittleDB({ url, apiKey, fetch });
    try {
      if (schema === "outcome-batch") {
        await expect(db.outcomes((body as { outcomes: OutcomeInput[] }).outcomes)).rejects
          .toMatchObject({ name: "LittleDBError", status: 400, code: "bad_request" });
      } else {
        expect(checkOutcome(body)).toMatchObject({ ok: false, error: expect.stringMatching(/^[^\n]+$/u) });
        await expect(db.outcome(body as OutcomeInput)).rejects
          .toMatchObject({ name: "LittleDBError", status: 400, code: "bad_request" });
        await expect(db.outcomes([{ sessionId: "sess-1", name: "resolved", value: 1 }, body as OutcomeInput]))
          .rejects.toMatchObject({ code: "bad_request" });
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await db.shutdown();
    }
  },
);

test("runs offline without a key, says so once, and names both sources of one", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const db = littleDBFromEnv({}, { LITTLEDB_URL: url });
  const where = /project settings in LittleDB, or use the tracing key printed by `littledb deploy`/;
  littleDBFromEnv({}, { LITTLEDB_URL: url });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(where));
  expect(db.offline).toBe(true);
  expect(await db.resolve({ kind: "harness", slug: "a", bootstrap: { system: "mine" } })).toMatchObject({ content: { system: "mine" } });
  await expect(db.check()).rejects.toMatchObject({ code: "no_key", message: expect.stringMatching(where) });
  warn.mockRestore();
});

type TokenVector = {
  name: string;
  kind?: never;
  options: SignUserTokenOptions;
  issuedAtSeconds: number;
  verifyAtSeconds: number;
  token: string;
  expect: "accept" | "expired" | "invalid_signature";
  changedPayload?: { sub: string } | { roles: string[] };
};
type SealedTokenVector = {
  name: string;
  kind: "sealed";
  issuedAtSeconds: number;
  verifyAtSeconds: number;
  connection: string;
  use: "chat" | "delete";
  testMemory?: true;
  token: string;
} & ({ expect: "accept"; expectedParams: Record<string, unknown> } | { expect: "invalid_sealed" });
const vectors = readJSON<{
  scoreId: Array<{ traceId: string; spanId: string | null; name: string; source: contract.ScoreSource; id: string }>;
  feedbackId: Array<{ userId: string; messageId: string; selection?: contract.FeedbackSelection; id: string }>;
  outcomeId: Array<{ sessionKey: string; name: string; id: string }>;
  signUserToken: { publicTestKey: string; cases: (TokenVector | SealedTokenVector)[] };
}>("vectors.json", wire);

test.each(vectors.scoreId)("scoreId for $traceId / $spanId / $name / $source is $id", (vector) => {
  expect(scoreId(vector.traceId, vector.spanId ?? undefined, vector.name, vector.source)).toBe(vector.id);
});

test.each(vectors.feedbackId)("feedbackId for $messageId is $id", (vector) => {
  expect(feedbackId(vector.userId, vector.messageId, vector.selection)).toBe(vector.id);
});

test.each(vectors.outcomeId)("outcomeId for $sessionKey / $name is $id", (vector) => {
  expect(outcomeId(vector.sessionKey, vector.name)).toBe(vector.id);
});

test.each(vectors.signUserToken.cases.filter((vector) => vector.kind !== "sealed"))("lut4 $name reproduces its token and verification outcome", async (vector) => {
  const { publicTestKey } = vectors.signUserToken;
  const signed = await signUserToken(publicTestKey, vector.options, vector.issuedAtSeconds);
  const [signedPrefix, signedPayload, signedMac] = signed.split(".");
  expect(signedPrefix).toBe("lut4");
  const claims = JSON.parse(Buffer.from(signedPayload!, "base64url").toString("utf8")) as {
    sub: string; aud: string; iat: number; exp: number; roles?: string[];
  };
  expect(claims.roles).toEqual(vector.options.roles);
  const reproduced = vector.changedPayload === undefined
    ? signed
    : `lut4.${Buffer.from(JSON.stringify({ ...claims, ...vector.changedPayload }), "utf8").toString("base64url")}.${signedMac}`;
  expect(reproduced).toBe(vector.token);

  // Independently check the fixture signature and expiration. The service verifier lives
  // outside this SDK, and the key and every identity here are public test values.
  const [prefix, payload, mac] = vector.token.split(".");
  const key = hkdfSync("sha384", publicTestKey, "", "littledb/user-token/lut4/v1", 48);
  const expected = createHmac("sha384", Buffer.from(key)).update(`${prefix}.${payload}`).digest();
  const actual = Buffer.from(mac!, "base64url");
  expect(claims).toMatchObject({
    sub: vector.options.user, aud: vector.options.connection, iat: vector.issuedAtSeconds,
    exp: vector.issuedAtSeconds + (vector.options.expiresInSeconds ?? 300),
  });
  const verified = timingSafeEqual(actual, expected)
    ? claims.exp <= vector.verifyAtSeconds ? "expired" : "accept"
    : "invalid_signature";
  expect(verified).toBe(vector.expect);
});

type SealedClaims = {
  sub: string;
  aud: string | string[];
  iat: number;
  exp: number;
  use?: "chat" | "delete";
  sealed: string;
};

// This reference opens only the envelope. Tests check the outer signature and claims separately.
function openSealed(prefix: string, claims: SealedClaims, testMemory = false): Record<string, unknown> {
  if (prefix !== "lut4" || (claims.use ?? "chat") !== "chat") throw new Error("Unexpected sealed claim");
  const { sealed, sub, aud, iat, exp } = claims;
  const bytes = Buffer.from(sealed, "base64url");
  if (bytes.length < 44 || sealed !== bytes.toString("base64url")) throw new Error("Invalid sealed encoding");
  const salt = bytes.subarray(0, 16);
  const iv = bytes.subarray(16, 28);
  const tag = bytes.subarray(-16);
  const info = testMemory ? "littledb/test-memory/lut4/sealed/v1" : "littledb/user-token/lut4/sealed/v1";
  const key = Buffer.from(hkdfSync("sha384", vectors.signUserToken.publicTestKey, salt, info, 32));
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(JSON.stringify([info, sub, aud, iat, exp])));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(bytes.subarray(28, -16)), decipher.final()]);
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  if (!isJsonObject(value) || !isJsonObject(value.params)) throw new Error("Invalid sealed plaintext");
  return value.params;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

test.each(vectors.signUserToken.cases.filter((vector) => vector.kind === "sealed"))("user token $name has the expected envelope outcome", (vector) => {
  const [prefix, payload, mac] = vector.token.split(".") as [string, string, string];
  const hash = prefix === "lut3" ? "sha256" : "sha384";
  const signer = vector.testMemory ? "test-memory" : "user-token";
  const info = `littledb/${signer}/${prefix}/v1`;
  const key = Buffer.from(hkdfSync(hash, vectors.signUserToken.publicTestKey, "", info, prefix === "lut3" ? 32 : 48));
  expect(mac).toBe(createHmac(hash, key).update(`${prefix}.${payload}`).digest("base64url"));
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SealedClaims;
  const audience = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  expect(audience).toContain(vector.connection);
  expect(claims.iat).toBe(vector.issuedAtSeconds);
  expect(claims.iat).toBeLessThanOrEqual(vector.verifyAtSeconds);
  expect(claims.exp).toBeGreaterThan(vector.verifyAtSeconds);
  expect(claims.use ?? "chat").toBe(vector.use);
  if (vector.expect === "accept") {
    expect(openSealed(prefix, claims, vector.testMemory)).toStrictEqual(vector.expectedParams);
  } else {
    expect(() => openSealed(prefix, claims, vector.testMemory)).toThrow();
  }
});

test("opens the SDK's randomized chat tokens independently and preserves params", async () => {
  const shared = { "": ["雪", true, null, -0] };
  const params = Object.assign(Object.create(null), { a: shared, b: shared, toJSON: "literal" },
    JSON.parse('{"__proto__":{"example":true}}')) as NonNullable<SignUserTokenOptions["params"]>;
  const options = { user: "fixture", connection: "connection_test_1", params };
  const tokens = await Promise.all([1, 2].map(() => signUserToken(vectors.signUserToken.publicTestKey, options, 1767323045)));
  const envelopes = tokens.map(token => {
    const [prefix, payload] = token.split(".") as [string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SealedClaims;
    expect(claims).not.toHaveProperty("params");
    expect(openSealed(prefix, claims)).toStrictEqual({ ...params });
    return Buffer.from(claims.sealed, "base64url");
  });
  expect(envelopes[0]!.subarray(0, 16)).not.toEqual(envelopes[1]!.subarray(0, 16));
  expect(envelopes[0]!.subarray(16, 28)).not.toEqual(envelopes[1]!.subarray(16, 28));
});

test("omits undefined properties at every object depth in params", async () => {
  const params = {
    first: undefined,
    tenant: "fixture",
    middle: undefined,
    nested: { empty: { value: undefined }, entries: [{ optional: undefined, id: 1 }] },
    last: undefined,
  };
  const token = await signUserToken(vectors.signUserToken.publicTestKey, {
    user: "fixture", connection: "connection_test_1", params,
  }, 1767323045);
  const [prefix, payload] = token.split(".") as [string, string];
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SealedClaims;
  expect(openSealed(prefix, claims)).toStrictEqual({ tenant: "fixture", nested: { empty: {}, entries: [{ id: 1 }] } });
});

test("seals empty and deeply nested JSON objects within the same wire limit", async () => {
  let nested: NonNullable<SignUserTokenOptions["params"]>[string] = null;
  for (let i = 0; i < 6_500; i++) nested = [nested];
  for (const params of [{}, { nested }]) {
    const token = await signUserToken(vectors.signUserToken.publicTestKey, {
      user: "fixture", connection: "connection_test_1", params,
    }, 1767323045);
    expect(token.length).toBeLessThanOrEqual(24_000);
    const [prefix, payload] = token.split(".") as [string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SealedClaims;
    const opened = openSealed(prefix, claims);
    if (!Object.hasOwn(params, "nested")) {
      expect(opened).toStrictEqual({});
      continue;
    }
    let value = opened.nested;
    for (let i = 0; i < 6_500; i++) {
      if (!Array.isArray(value) || value.length !== 1) throw new Error("Expected a one-item array");
      value = value[0];
    }
    expect(value).toBeNull();
  }
});
