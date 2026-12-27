import { afterEach, expect, test, vi } from "vitest";
import { createLittleDB } from "./client.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const runs = Array.from({ length: 40 }, (_, i) => ({
  runId: `run_${i}`, experimentId: "exp", traceId: `trace_${i}`, repetition: 0, tools: "live", attempt: 1,
  leaseUntil: "2026-11-17T00:00:00.000Z", subject: null, version: null, item: null, pins: [],
}));

test("40 failed completions with different run ids share one warning; new HTTP code/status and the rate window remain visible", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  let code = "invalid", status = 400, offset = 0;
  const db = createLittleDB({ url: "https://littledb.invalid", apiKey: "synthetic-key", fetch: async (input) => {
    if (new URL(String(input)).pathname === "/v1/worker/claim") {
      const claimed = runs.map((run) => ({ ...run, runId: `${run.runId}_${offset++}` }));
      return json({ runs: claimed });
    }
    return json({ error: { code, message: "Invalid request" } }, status);
  } });
  const worker = db.evalWorker({ subjects: ["harness:probe"], concurrency: 40, run: async () => ({ output: "x" }) });
  await worker.runOnce();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toContain("worker.complete");
  code = "bad_request";
  await worker.runOnce();
  expect(warn).toHaveBeenCalledTimes(2);
  status = 403;
  await worker.runOnce();
  expect(warn).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now() + 59_999);
  await worker.runOnce();
  expect(warn).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now() + 1);
  await worker.runOnce();
  expect(warn).toHaveBeenCalledTimes(4);
  await db.shutdown();
});

test("40 failed heartbeats with different run ids share one warning and a changed problem appears immediately", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let code = "ENOTFOUND", started = 0, heartbeats = 0;
  let ready!: () => void, finish!: () => void;
  const allStarted = new Promise<void>((resolve) => { ready = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const db = createLittleDB({ url: "https://littledb.invalid", apiKey: "synthetic-key", fetch: async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/worker/claim") return json({ runs });
    if (path.endsWith("/heartbeat")) {
      heartbeats++;
      throw Object.assign(new Error(`failed ${path}`), { code });
    }
    return json({});
  } });
  const pending = db.evalWorker({ subjects: ["harness:probe"], concurrency: 40, leaseMs: 12_000, run: async () => {
    if (++started === 40) ready();
    await held;
  } }).runOnce();
  try {
    await allStarted;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(heartbeats).toBe(40);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("worker.heartbeat");
    code = "SELF_SIGNED_CERT_IN_CHAIN";
    await vi.advanceTimersByTimeAsync(4_000);
    expect(heartbeats).toBe(80);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    finish();
    await pending;
    await db.shutdown();
  }
});

test("40 withheld spans with different ids share one warning; a new redaction reason appears immediately", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  let mode: "threw" | "changed" = "threw";
  const db = createLittleDB({
    url: "https://littledb.invalid", apiKey: "synthetic-key", flushIntervalMs: 60_000,
    fetch: async () => json({}),
    redact: ({ value }) => {
      if (mode === "threw") throw new Error("hook failed");
      return { ...value, id: "another" } as never;
    },
  });
  const spans = (batch: number) => Array.from({ length: 40 }, (_, i) => ({ traceId: "t", id: `span_${batch}_${i}`, name: "tool", startTime: "2026-11-17T00:00:00.000Z" }));
  db.ingest({ spans: spans(0) });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toContain("redaction threw");
  mode = "changed";
  db.ingest({ spans: spans(1) });
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls[1]?.[0]).toContain("redaction changed");
  mode = "threw";
  vi.setSystemTime(Date.now() + 59_999);
  db.ingest({ spans: spans(2) });
  expect(warn).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 1);
  db.ingest({ spans: spans(3) });
  expect(warn).toHaveBeenCalledTimes(3);
  expect(db.stats().dropped).toBe(160);
  await db.shutdown();
});
