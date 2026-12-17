import { afterEach, expect, test, vi } from "vitest";
import { checkOutcome, createLittleDB, littleDBFromEnv, outcomeId, redactStrings } from "./index.js";
import { testLittleDB } from "./testing.js";

const resolved = { sessionId: "sess-1", name: "resolved", value: 1 };
const receipt = { id: "out_0a4c2b627b3e110f480c3b70d39e7056", sessionKey: "sess-1", revision: null };

afterEach(() => vi.unstubAllGlobals());

test("stores repeated outcomes once, corrects at a higher revision and never changes a stale row", async () => {
  const fake = testLittleDB();
  try {
    expect(await fake.db.outcome(resolved)).toEqual(receipt);
    expect(await fake.db.outcome(resolved)).toEqual(receipt);
    expect(fake.outcomes.size).toBe(1);
    expect(await fake.db.outcome({ ...resolved, value: 0, revision: 3 })).toEqual({ ...receipt, revision: 3 });
    const stored = fake.outcomes.get(receipt.id);
    expect(stored).toMatchObject({ value: 0, final: true, revision: 3 });
    for (const revision of [2, 3, undefined]) {
      expect(await fake.db.outcome({ ...resolved, revision })).toEqual({ ...receipt, revision: 3, stale: true });
      expect(fake.outcomes.get(receipt.id)).toBe(stored);
    }
  } finally {
    await fake.db.shutdown();
  }
});

test("sends a session report immediately and resolves trace targets only after ingest", async () => {
  const fake = testLittleDB({ flushIntervalMs: 60_000 });
  const order = { traceId: "child", name: "order", label: "won", amount: 129.5, currency: "USD" };
  try {
    fake.db.ingest({ traces: [
      { id: "child", parentTraceId: "root", startTime: 1 },
      { id: "solo", startTime: 1 },
      { id: "root", sessionId: resolved.sessionId, startTime: 1 },
    ] });
    expect(await fake.db.outcome(resolved)).toEqual(receipt);
    expect(fake.requests.map(request => request.path)).toEqual(["/v1/outcomes"]);
    await expect(fake.db.outcome(order)).rejects.toMatchObject({ name: "LittleDBError", status: 404, code: "trace_not_found" });
    await fake.db.flush();

    expect(await fake.db.outcomes([order, { ...order, traceId: "solo" }])).toEqual(
      [resolved.sessionId, "solo"].map(sessionKey => ({ id: outcomeId(sessionKey, order.name), sessionKey, revision: null })),
    );
    await expect(fake.db.outcomes([
      { ...resolved, value: 9 }, { ...resolved, name: "new" }, { ...order, traceId: "missing" },
    ])).rejects.toMatchObject({ status: 404, code: "trace_not_found" });
    expect(fake.outcomes.size).toBe(3);
    expect(fake.outcomes.get(receipt.id)?.value).toBe(1);
  } finally {
    await fake.db.shutdown();
  }
});

test("retracts only on request and keeps the revision fence for withdrawn outcomes", async () => {
  const fake = testLittleDB();
  const id = "out_test/with space?🔑";
  try {
    await fake.db.outcome({ ...resolved, id, revision: 3 });
    const stale = { removed: 0, stale: true, revision: 3 };
    expect(await fake.db.retractOutcome(id)).toEqual(stale);
    expect(await fake.db.retractOutcome(id, { revision: 2 })).toEqual(stale);
    expect(fake.outcomes.has(id)).toBe(true);
    expect(await fake.db.retractOutcome(id, { revision: 3 })).toEqual({ removed: 1 });
    expect(fake.requests.at(-1)).toMatchObject({
      method: "DELETE", path: "/v1/outcomes/out_test%2Fwith%20space%3F%F0%9F%94%91?revision=3", body: undefined,
    });
    expect(fake.outcomes.has(id)).toBe(false);
    expect(await fake.db.retractOutcome(id, { revision: 3 })).toEqual({ removed: 0 });
    expect(await fake.db.outcome({ ...resolved, id, revision: 3 })).toEqual({ id, sessionKey: "sess-1", revision: 3, stale: true });
    expect(fake.outcomes.has(id)).toBe(false);
    expect(await fake.db.outcome({ ...resolved, id, revision: 4 })).toEqual({ id, sessionKey: "sess-1", revision: 4 });
    expect(fake.outcomes.has(id)).toBe(true);

    await fake.db.outcome(resolved);
    expect(await fake.db.retractOutcome(receipt.id)).toEqual({ removed: 1 });
    await expect(fake.db.retractOutcome(receipt.id)).rejects.toMatchObject({ status: 404, code: "not_found" });
  } finally {
    await fake.db.shutdown();
  }
});

test("accepts the engine's nullable fields, historical currency codes and timestamp forms", async () => {
  const fake = testLittleDB();
  const first = {
    ...resolved, traceId: null, value: null, label: "", currency: "BGN", final: null,
    occurredAt: 1_234.9, revision: null, metadata: null,
  };
  const second = {
    ...resolved, id: "", name: "pnl", amount: -20, currency: "USD", final: false,
    occurredAt: "1970-01-01T01:00:02.123456+01:00", metadata: { synthetic: [1, null] },
  };
  try {
    expect(checkOutcome(first)).toEqual({ ok: true, value: first });
    const [firstReceipt, secondReceipt] = await fake.db.outcomes([first, second]);
    expect(fake.outcomes.get(firstReceipt!.id)).toMatchObject({
      label: "", currency: "BGN", occurredAt: "1970-01-01T00:00:01.234Z", final: true,
    });
    expect(secondReceipt?.id).toBe("");
    expect(fake.outcomes.get("")).toMatchObject({
      amount: -20, occurredAt: "1970-01-01T00:00:02.123Z", final: false, metadata: second.metadata,
    });
  } finally {
    await fake.db.shutdown();
  }
});

test("masks outcome content before sending and withholds an entire batch when masking fails", async () => {
  const mask = redactStrings(() => "masked");
  const fake = testLittleDB({ redact: item => {
    if (item.kind === "outcome" && item.value.name === "reject") throw new Error("fixture");
    return mask(item);
  } });
  try {
    expect(await fake.db.outcome({ ...resolved, label: "synthetic label", metadata: { original: "synthetic text" } })).toEqual(receipt);
    expect(fake.outcomes.get(receipt.id)).toMatchObject({ label: "masked", metadata: { masked: "masked" }, value: 1 });
    await expect(fake.db.outcomes([resolved, { ...resolved, name: "reject" }])).rejects.toMatchObject({ code: "redaction" });
    expect(fake.requests).toHaveLength(1);
  } finally {
    await fake.db.shutdown();
  }
});

test("reports a malformed success receipt as a LittleDBError", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"outcomes":[]}', { status: 201 }));
  const db = createLittleDB({ url: "https://littledb.test", apiKey: "ldb_test", fetch });
  try {
    await expect(db.outcome(resolved)).rejects.toMatchObject({ name: "LittleDBError", code: "invalid_response" });
  } finally {
    await db.shutdown();
  }
});

test("accepts session outcomes offline without calling fetch or redaction", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const globalFetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", globalFetch);
  const redact = vi.fn(redactStrings(() => "masked"));
  const db = littleDBFromEnv({ fetch, redact }, {});
  try {
    expect(db.offline).toBe(true);
    expect(await db.outcome(resolved)).toEqual(receipt);
    expect(await db.outcomes([resolved, { ...resolved, revision: 3 }])).toEqual([receipt, { ...receipt, revision: 3 }]);
    expect(await db.retractOutcome(receipt.id)).toEqual({ removed: 0 });
    await db.flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(redact).not.toHaveBeenCalled();
  } finally {
    await db.shutdown();
  }
});
