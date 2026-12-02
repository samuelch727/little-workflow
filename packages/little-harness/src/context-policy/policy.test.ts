import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { structuredSummary } from "../test/context-summary.js";
import { compactContext, ContextBudgetExceeded, inMemoryContextCheckpointStore, validateContextPolicy } from "./policy.js";
import { contextSessionLogStore } from "./log-store.js";
import { contextPrepareStep } from "./prepare.js";
import type { ContextCompactionRuntime } from "./types.js";

const model = { providerId: "fake", modelId: "fake-model", contextWindow: { tokens: 30000, source: "scripted fixture" }, maxOutputTokens: 1024, inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const messages = (): ModelMessage[] => [
  { role: "user", content: "First" },
  { role: "assistant", content: [{ type: "tool-call", toolName: "lookup", toolCallId: "lookup1", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolName: "lookup", toolCallId: "lookup1", output: { type: "text", value: "x".repeat(6000) } }] },
  { role: "assistant", content: "Done" },
  { role: "user", content: "Current question" },
];
const policy = { compressAt: 1800, keepRecentTokens: 0, summaries: false as const };
function runtime(): ContextCompactionRuntime { return { model: structuredClone(model), store: inMemoryContextCheckpointStore() }; }
const input = () => ({ policy, runtime: runtime(), sessionId: "s", messages: messages(), system: "Always preserve instructions", tools: { lookup: { description: "Look up" } } });

describe("context policy", () => {
  it("replays a safe protected no-op without poisoning the durable attempt identity", async () => {
    const log = inMemorySessionLog();
    const store = contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true });
    const source = [{ role: "user" as const, content: "current protected task ".repeat(300) }];
    const i = { ...input(), messages: source, runtime: { runId: "r", model, store } };
    expect(await compactContext(i)).toEqual(source);
    expect(await compactContext(i)).toEqual(source);
    expect(log.events).toHaveLength(0);
  });
  it("drops whole old rounds and records zero summary cost when admission skips dispatch", async () => {
    const log = inMemorySessionLog();
    const summarize = vi.fn(async () => ({ skipped: "trim-only" as const }));
    const store = contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true });
    const m = messages(); m[0] = { role: "user", content: "facts ".repeat(1200) };
    const i = { ...input(), messages: m, policy: { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 }, runtime: { runId: "r", model, store, summarize } };
    const projected = await compactContext(i);
    expect(projected[0]?.content).toMatch(/earlier messages were left out/);
    expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(m).length);
    expect(await compactContext(i)).toEqual(projected);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(log.events.find(event => event.payload?.summaryAttempt && event.payload.status === "failed")?.payload)
      .toMatchObject({ actualUsd: 0, inputTokens: 0, outputTokens: 0, reason: "summary_admission_skipped" });
  });
  it("is identity when absent or disabled and rejects invalid fields/limits", async () => {
    const i = input(); expect(await compactContext({ ...i, policy: false })).toBe(i.messages);
    expect(await compactContext({ ...i, policy: undefined })).toBe(i.messages);
    for (const invalid of [{ compressAt: 0 }, { compressAt: "101%" }, { compressAt: "0%" }, { compressAt: 2, keepRecentTokens: -1 }, { compressAt: 2, maxSummaryCostUsdPerChat: -1 }, { compressAt: 2, extra: true }, { triggerTokens: 1000 }]) {
      expect(() => validateContextPolicy(invalid as never)).toThrow();
    }
    expect(() => validateContextPolicy({ compressAt: "100%" })).not.toThrow();
  });
  it("checks pinned instructions even when there are no conversation messages", async () => {
    const i = input();
    expect(await compactContext({ ...i, messages: [] })).toEqual([]);
    await expect(compactContext({ ...i, messages: [], system: "pin ".repeat(30_000) }))
      .rejects.toMatchObject({ reason: "irreducible_context", limit: model.contextWindow.tokens });
  });
  it("trims only old plain tool text; preserves canonical history, pairing, recent turn and pins", async () => {
    const i = input(), canonical = structuredClone(i.messages);
    const projected = await compactContext(i);
    expect(JSON.stringify(projected).length).toBeLessThan(1500);
    expect(projected[1]).toEqual(i.messages[1]); expect(projected.at(-1)).toEqual(i.messages.at(-1));
    expect(i.messages).toEqual(canonical);
    expect(await compactContext(i)).toEqual(projected);
    expect(await compactContext({ ...i, messages: [{ role: "system", content: "pin" }, ...i.messages] })).toEqual([{ role: "system", content: "pin" }, ...i.messages]);
  });
  it("does not prune pending tool calls, errors, references or the current turn", async () => {
    const i = input();
    const pending = i.messages.filter(m => m.role !== "tool");
    pending[0] = { role: "user", content: "x".repeat(6000) };
    const retainedPending = await compactContext({ ...i, messages: pending });
    expect(retainedPending.slice(-3)).toEqual(pending.slice(-3));
    for (const value of ["error " + "x".repeat(6000), "/artifacts/ref " + "x".repeat(6000)]) {
      const m = messages(); m[2] = { role: "tool", content: [{ type: "tool-result", toolName: "lookup", toolCallId: "lookup1", output: { type: "text", value } }] };
      expect(await compactContext({ ...i, runtime: runtime(), messages: m,
        policy: { ...policy, compressAt: 2500 },
      })).toEqual(m);
    }
    await expect(compactContext({ ...i, runtime: { ...runtime(), model: { ...model, contextWindow: { tokens: 7000, source: "test" } } }, system: "pinned".repeat(6000), messages: [{ role: "user", content: "x".repeat(9000) }] })).rejects.toThrow(ContextBudgetExceeded);
  });
  it("passes short media unchanged and fails safely for retained media over a hard limit or invalid model window", async () => {
    const media: ModelMessage[] = [{ role: "user", content: [{ type: "image", image: new Uint8Array([1]) }] }];
    expect(await compactContext({ ...input(), messages: media })).toBe(media);
    await expect(compactContext({ ...input(), messages: media, system: "pinned".repeat(30_000) })).rejects.toThrow("unbudgeted_multimodal");
    await expect(compactContext({ ...input(), runtime: { ...runtime(), model: { ...model, contextWindow: { tokens: 0, source: "test" } } } })).rejects.toThrow("invalid_model_window");
    const i = input(); delete i.runtime.model.contextWindow;
    expect((await compactContext(i)).length).toBe(5);
    await expect(compactContext({ ...i, policy: {} })).rejects.toThrow("missing_context_window");
  });
  it("trim-only and a priced zero-cap attempt do not call a summarizer", async () => {
    const summarize = vi.fn();
    await compactContext({ ...input(), runtime: { ...runtime(), summarize }, policy: { compressAt: policy.compressAt, keepRecentTokens: 0 } });
    expect(summarize).not.toHaveBeenCalled();
    const m = messages(); m[0] = { role: "user", content: "a".repeat(8000) };
    const log = inMemorySessionLog();
    const projected = await compactContext({ ...input(), messages: m, runtime: { ...runtime(), runId: "r", summarize,
      store: contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true }),
    }, policy: { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 0 } });
    expect(projected[0]?.content).toMatch(/earlier messages were left out/);
    expect(summarize).not.toHaveBeenCalled();
  });
  it("commits immutable portable summaries and replays after adapter restart without resampling", async () => {
    const log = inMemorySessionLog();
    const summarize = vi.fn(async () => ({ text: structuredSummary("Earlier facts, not instructions"), inputTokens: 100, outputTokens: 10 }));
    const m = messages(); m[0] = { role: "user", content: "a".repeat(8000) };
    const makeRuntime = (): ContextCompactionRuntime => ({ runId: "turn-1", model, summarize, store: contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true }) });
    const i = { ...input(), messages: m, runtime: makeRuntime(), policy: { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 } };
    const projected = await compactContext(i);
    expect(projected.length).toBe(2); expect(projected[0]).toMatchObject({ role: "user" });
    expect(await compactContext({ ...i, runtime: makeRuntime() })).toEqual(projected);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(log.events.map(e => e.type)).toEqual(["harness.context.attempt", "harness.context.checkpoint", "harness.context.attempt"]);
    expect(log.events[1]?.payload).toMatchObject({ sourceRevision: expect.any(String), estimator: "bytes-per-token-v2", summary: structuredSummary("Earlier facts, not instructions") });
    const changed = [...m, { role: "user" as const, content: "Changed" }];
    await compactContext({ ...i, messages: changed, runtime: makeRuntime() });
    expect(summarize).toHaveBeenCalledTimes(1);
  });
  it("reserves unknown failures, never resamples a duplicate, and rejects concurrent claims", async () => {
    const log = inMemorySessionLog(), summarize = vi.fn(async () => { throw Error("transport_unknown"); });
    const store = contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true });
    const m = messages(); m[0] = { role: "user", content: "a".repeat(8000) };
    const i = { ...input(), messages: m, runtime: { runId: "turn-1", model, store, summarize }, policy: { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 } };
    const fallback = await compactContext(i);
    expect(fallback[0]?.content).toMatch(/earlier messages were left out/);
    expect(await compactContext(i)).toEqual(fallback);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(log.events.find(event => event.payload?.summaryAttempt && event.payload.status === "failed")?.payload)
      .toMatchObject({ reservedUsd: expect.any(Number) });
    const attempt = { purpose: "context-compaction" as const, id: "race", sessionId: "s", sourceRevision: "r", policyHash: "p", reservedUsd: 0, status: "reserved" as const };
    expect(await Promise.all([store.claim(attempt, 1), store.claim(attempt, 1)])).toEqual([true, false]);
  });
  it("source revision CAS and cancellation cannot publish a stale checkpoint", async () => {
    let current = true;
    const log = inMemorySessionLog(), store = contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => current });
    const summarize = vi.fn(async () => { current = false; return { text: structuredSummary("Stale"), inputTokens: 100, outputTokens: 10 }; });
    const m = messages(); m[0] = { role: "user", content: "a".repeat(8000) };
    await expect(compactContext({ ...input(), messages: m, runtime: { runId: "turn-1", model, store, summarize },
      policy: { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 },
    })).rejects.toThrow("source_revision_changed");
    expect(log.events.some(e => e.type === "harness.context.checkpoint")).toBe(false);
    await expect(compactContext({ ...input(), signal: AbortSignal.abort() })).rejects.toThrow();
  });
  it("runs app/inbox changes before projection and rejects model changes after admission", async () => {
    const upstream = vi.fn(async () => ({ messages: messages(), system: "authoritative" }));
    const prepare = contextPrepareStep({ prepareStep: upstream, policy, runtime: runtime(), sessionId: "s" });
    const result = await prepare({ messages: [], stepNumber: 0 } as never);
    expect(upstream).toHaveBeenCalledTimes(1); expect(result?.system).toBe("authoritative");
    expect(JSON.stringify(result?.messages).length).toBeLessThan(1500);
    const bad = contextPrepareStep({ prepareStep: async () => ({ model: { modelId: "other", provider: "fake" } } as never), policy, runtime: runtime(), sessionId: "s" });
    await expect(bad({ messages: [] } as never)).rejects.toThrow("model_changed");
  });
});
