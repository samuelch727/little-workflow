import { afterEach, expect, test, vi } from "vitest";
import { createLittleDB, littleDBFromEnv } from "./client.js";
import { createExporter } from "./exporter.js";
import { createTransport, LittleDBError } from "./http.js";
import { fakeLittleDB } from "./test/fake-littledb.js";
import { testLittleDB } from "./testing.js";

const at = "2026-11-01T00:00:00.000Z";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const client = (fake: ReturnType<typeof fakeLittleDB>) => createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, flushIntervalMs: 60_000, onError: () => {} });

test.each<{ scopes: ("read" | "ingest" | "resolve")[] }>([{ scopes: ["ingest", "resolve"] }, { scopes: ["ingest", "read"] }])("check proves ingest then resolve with exact empty requests and no project writes, with scopes $scopes", async ({ scopes }) => {
  const fake = fakeLittleDB({ scopes });
  const db = client(fake);
  db.ingest({ traces: [{ id: "queued", startTime: at }] });
  expect(await db.check()).toEqual({ ok: true, url: "http://littledb.test/v1" });
  expect(fake.requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
    { method: "POST", path: "/v1/ingest", body: {} },
    { method: "POST", path: "/v1/resolve/batch", body: { items: [] } },
  ]);
  expect(db.stats()).toEqual({ queued: 1, sent: 0, dropped: 0 });
  expect([fake.traces.size, fake.spans.size, fake.scores.size, fake.plans.size]).toEqual([0, 0, 0, 0]);
  await db.shutdown();
  expect(fake.traces.has("queued")).toBe(true);
});
test.each<{ scopes: ("read" | "ingest" | "resolve")[] }>([{ scopes: [] }, { scopes: ["read"] }, { scopes: ["resolve"] }, { scopes: ["ingest"] }])("check explains the missing permission with scopes $scopes", async ({ scopes }) => {
  const fake = fakeLittleDB({ scopes });
  const db = client(fake);
  const error = await db.check().catch((e: unknown) => e) as LittleDBError;
  const missing = scopes.includes("ingest") ? "resolve" : "ingest";
  expect(error).toMatchObject({ status: 403, code: "forbidden", retryable: false });
  expect(error.message).toContain(`"${missing}" permission`);
  expect(error.message).toContain(missing === "resolve" ? "the app runs its own prompt" : "traces, spans and scores cannot be sent");
  expect(error.message).toContain('Make a key with "For an app"');
  expect(fake.requests).toHaveLength(missing === "resolve" ? 2 : 1);
  expect([fake.traces.size, fake.spans.size, fake.scores.size, fake.plans.size]).toEqual([0, 0, 0, 0]);
  await db.shutdown();
});
test("wrong key is 401 and does not retry or create project data", async () => {
  const fake = fakeLittleDB();
  const db = createLittleDB({ url: fake.url, apiKey: "synthetic-wrong-key", fetch: fake.fetch });
  await expect(db.check()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  expect(fake.requests).toHaveLength(1);
  expect([fake.traces.size, fake.spans.size, fake.scores.size]).toEqual([0, 0, 0]);
});
test.each([
  { label: "HTML 200 on both routes", route: "both", status: 200, body: "<html>Invented Person invented@example.example</html>" },
  { label: "HTML 200 on ingest only", route: "ingest", status: 200, body: "<html>Invented Person</html>" },
  { label: "HTML 200 on resolve only", route: "batch", status: 200, body: "<html>Invented Person</html>" },
  { label: "items missing", route: "batch", status: 200, body: '{}' },
  { label: "items is an object", route: "batch", status: 200, body: '{"items":{}}' },
  { label: "ingest array", route: "ingest", status: 201, body: '[]' },
  { label: "ingest null", route: "ingest", status: 200, body: 'null' },
  { label: "ingest string", route: "ingest", status: 200, body: '"invented@example.example"' },
  { label: "empty ingest", route: "ingest", status: 204, body: null },
  { label: "HTML 403 ingest", route: "ingest", status: 403, body: "<html>Invented Person</html>" },
  { label: "HTML 403 resolve", route: "batch", status: 403, body: "<html>invented@example.example</html>" },
  { label: "non-envelope JSON 401", route: "ingest", status: 401, body: '{"message":"invented@example.example"}' },
  { label: "malformed error envelope", route: "batch", status: 403, body: '{"error":{"code":"forbidden"}}' },
])("check rejects $label with status and safe origin/host guidance, without body text", async ({ route, status, body }) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (route === "both" || path.endsWith(`/${route}`)) return new Response(body, { status });
    return new Response(path.endsWith("/batch") ? '{"items":[]}' : '{}');
  });
  const onError = vi.fn();
  const db = createLittleDB({ url: "https://synthetic-user:synthetic-pass@littledb.example:8443", apiKey: "synthetic-key", fetch, onError });
  const error = await db.check().catch((e: unknown) => e) as LittleDBError;
  expect(error).toBeInstanceOf(LittleDBError);
  expect(error).toMatchObject({ status, code: "unexpected_response" });
  expect(error.message).toBe(`LittleDB check: https://littledb.example:8443 answered HTTP ${status}, but not as LittleDB does. Something on the network may be answering for it: check the URL, and ask for littledb.example:8443 to be allowed through the proxy or filter.`);
  expect(JSON.stringify(error)).not.toMatch(/Invented Person|invented@example|synthetic-user|synthetic-pass|synthetic-key/);
  expect(error.cause).toBeUndefined();
  expect(error.details).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(route === "batch" ? 2 : 1);
  expect(onError).not.toHaveBeenCalled();
  expect(db.stats()).toEqual({ queued: 0, sent: 0, dropped: 0 });
  await db.shutdown();
});

test.each(["/v1/ingest", "/v1/resolve/batch"])("check preserves LittleDB error envelopes on %s, including non-forbidden 403", async (path) => {
  for (const [status, code] of [[401, "unauthorized"], [400, "bad_request"], [404, "not_found"], [403, "project_disabled"], [400, "http_400"]] as const) {
    const fake = fakeLittleDB();
    fake.override((r) => r.path === path ? { status, body: { error: { code, message: "Synthetic server error", details: { synthetic: true } } } } : undefined);
    const db = client(fake);
    const error = await db.check().catch((e: unknown) => e) as LittleDBError;
    expect(error).toMatchObject({ status, code, details: { synthetic: true } });
    expect(error.message).toContain("Synthetic server error");
    expect(error.message).not.toContain("permission");
    await db.shutdown();
  }
});
test.each([400, 404, 500])("HTTP %s cannot count as a permission proof", async (status) => {
  const fake = fakeLittleDB();
  fake.override(() => ({ status, body: { error: { code: "fixture", message: "fixture" } } }));
  await expect(client(fake).check()).rejects.toMatchObject({ status });
  expect(fake.requests).toHaveLength(1);
  expect(fake.traces.size).toBe(0);
});
test("check does not open, close or reset the resolver breaker", async () => {
  const fake = fakeLittleDB();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, breakerFailures: 1, onError: () => {} });
  fake.override((r) => r.path === "/v1/resolve" ? { status: 503, body: {} } : undefined);
  await db.resolve({ kind: "harness", slug: "a" });
  await db.check();
  await db.resolve({ kind: "harness", slug: "b" });
  expect(fake.requests.filter((r) => r.path === "/v1/resolve")).toHaveLength(1);
  // A failing check on a fresh client cannot open its breaker either.
  const fresh = client(fake);
  fake.clearOverrides();
  fake.override((r) => r.path === "/v1/ingest" ? { status: 503, body: {} } : undefined);
  await expect(fresh.check()).rejects.toMatchObject({ status: 503 });
  await fresh.resolve({ kind: "harness", slug: "fresh" });
  expect(fake.requests.filter((r) => r.path === "/v1/resolve")).toHaveLength(2);
});
test("testLittleDB answers the same check without creating a subject, version, score or trace", async () => {
  const fake = testLittleDB();
  expect(await fake.db.check()).toMatchObject({ ok: true });
  expect(fake.requests.map((r) => r.path)).toEqual(["/v1/ingest", "/v1/resolve/batch"]);
  expect(fake.versions("harness:probe")).toEqual([]);
  expect(fake.traces.size).toBe(0);
  expect(fake.spansOf("probe")).toEqual([]);
  expect(fake.scores.size).toBe(0);
  fake.setDown(true);
  await expect(fake.db.check()).rejects.toMatchObject({ status: 0, code: "network" });
  expect(fake.requests).toHaveLength(3);
});
test("both testing helpers return LittleDB's empty-ingest counts, subjects array and batch items", async () => {
  const fake = fakeLittleDB();
  const testing = testLittleDB();
  for (const db of [client(fake), testing.db]) {
    expect(await db.request("POST", "/ingest", {})).toEqual({ traces: 0, spans: 0, scores: 0 });
    expect(await db.request("GET", "/subjects")).toEqual({ subjects: [] });
    expect(await db.request("POST", "/resolve/batch", { items: [] })).toEqual({ items: [] });
    await db.shutdown();
  }
});
test("offline check sends nothing, even with a custom fetch and aborted signal", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const db = littleDBFromEnv({ fetch }, {});
  expect(await db.check({ signal: AbortSignal.abort() })).toEqual({ ok: true, url: "http://littledb.offline/v1", offline: true });
  expect(fetch).not.toHaveBeenCalled();
  expect(db.stats()).toEqual({ queued: 0, sent: 0, dropped: 0 });
});
test("no-process littleDBFromEnv defaults to offline", async () => {
  vi.stubGlobal("process", undefined);
  try { expect(await littleDBFromEnv().check()).toMatchObject({ ok: true, offline: true }); }
  finally { vi.unstubAllGlobals(); }
});
test("unreachable check rejects once without onError, retries or queue effects", async () => {
  const cause = new TypeError("fetch failed", { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) });
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(cause);
  const onError = vi.fn();
  const db = createLittleDB({ url: "https://synthetic.invalid", apiKey: "synthetic-key", fetch, onError });
  await expect(db.check()).rejects.toMatchObject({ status: 0, code: "network", problem: "unreachable", cause });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(db.stats()).toEqual({ queued: 0, sent: 0, dropped: 0 });
});
test("check passes per-request timeout and cancellation through both probes", async () => {
  const seen: AbortSignal[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const signal = init!.signal!;
    seen.push(signal);
    if (seen.length === 1) return new Response("{}");
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const db = createLittleDB({ url: "https://synthetic.invalid", apiKey: "synthetic-key", fetch });
  await expect(db.check({ timeoutMs: 12 })).rejects.toMatchObject({ status: 0, code: "timeout" });
  expect(seen).toHaveLength(2);
  const controller = new AbortController();
  controller.abort(new Error("synthetic caller cancellation"));
  await expect(db.check({ signal: controller.signal })).rejects.toMatchObject({ status: 0, code: "network", cause: controller.signal.reason });
  expect(seen).toHaveLength(2);
  const active = new AbortController();
  const pending = db.check({ signal: active.signal });
  active.abort();
  await expect(pending).rejects.toMatchObject({ code: "network" });
});
test.each([403, 503])("ingest loss reports actual dropped count and attempts for HTTP %s", async (status) => {
  const fake = fakeLittleDB();
  fake.override(() => ({ status, body: { error: { code: "refused", message: "no" } } }));
  const onError = vi.fn();
  const sleep = vi.fn(async () => {});
  const exporter = createExporter({ transport: createTransport({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch }), onError, sleep });
  exporter.enqueue({ traces: Array.from({ length: 37 }, (_, n) => ({ id: `trace-${n}`, startTime: at })) });
  await exporter.flush();
  const attempts = status === 403 ? 1 : 5;
  expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(LittleDBError), { operation: "ingest", dropped: 37, attempts });
  expect(fake.requests).toHaveLength(attempts);
  expect(sleep).toHaveBeenCalledTimes(attempts - 1);
  expect(exporter.stats()).toEqual({ queued: 0, sent: 0, dropped: 37 });
});
test("default warning reports real loss and distinguishes machine cause codes without keying on their messages", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fake = fakeLittleDB();
  fake.override((r) => r.path === "/v1/ingest" ? { status: 403, body: { error: { code: "forbidden", message: "no" } } } : undefined);
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, flushIntervalMs: 60_000, breakerFailures: 100 });
  db.ingest({ traces: [{ id: "one", startTime: at }] });
  await db.flush();
  expect(String(warn.mock.calls[0]?.[0])).toContain("dropped 1 item after 1 attempt");
  let code = "ENOTFOUND", message = "first host";
  const bad = createLittleDB({ url: fake.url, apiKey: fake.apiKey, breakerFailures: 100, fetch: async () => { throw Object.assign(new Error(message), { code }); } });
  await bad.resolve({ kind: "harness", slug: "a" });
  await bad.resolve({ kind: "harness", slug: "b" });
  expect(warn).toHaveBeenCalledTimes(2);
  message = "second host";
  await bad.resolve({ kind: "harness", slug: "c" });
  expect(warn).toHaveBeenCalledTimes(2);
  code = "EAI_AGAIN";
  await bad.resolve({ kind: "harness", slug: "c-again" });
  expect(warn).toHaveBeenCalledTimes(3);
  code = "SELF_SIGNED_CERT_IN_CHAIN";
  await bad.resolve({ kind: "harness", slug: "d" });
  expect(warn).toHaveBeenCalledTimes(4);
});
