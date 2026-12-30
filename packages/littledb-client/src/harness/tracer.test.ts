import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, generateHarness, harnessToolContext, localHost, virtualHost } from "@little-stack/harness";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLittleDB } from "../client.js";
import { fakeLittleDB } from "../test/fake-littledb.js";
import type { IngestBatch, SpanInput, TraceInput } from "../contract.js";
import { createMemoryLinks } from "../memory.js";
import { redactStrings } from "../redact.js";
import { toLittleDBCompute } from "../util.js";
import { createHarnessTracer, turnTraceId, type HarnessEventLike } from "./tracer.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = {
  inputTokens: { total: 1000, noCache: 200, cacheRead: 700, cacheWrite: 100 },
  outputTokens: { total: 40, text: 40, reasoning: 0 },
};

/** A model that looks an order up, then answers; with `preamble`, it says so before looking. */
function supportModel(preamble?: string) {
  let calls = 0;
  return new MockLanguageModelV3({
    provider: "anthropic.messages",
    modelId: "claude-test",
    doGenerate: async () => {
      calls += 1;
      if (calls % 2 === 1) {
        return {
          content: [
            ...(preamble === undefined ? [] : [{ type: "text" as const, text: preamble }]),
            { type: "tool-call" as const, toolCallId: `call_${calls}`, toolName: "lookup_order", input: JSON.stringify({ orderId: "A1" }) },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_use" },
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "Your order A1 shipped." }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage,
        warnings: [],
      };
    },
  });
}

const liveAt = "2026-11-18T00:00:00.000Z";
const liveTraceId = turnTraceId("session", "turn-1");
const captured = (preview: string) => ({ captured: true, preview });

function recordLiveSpans(options: { captureContent?: boolean; traceId?: string; redact?: ReturnType<typeof redactStrings> } = {}) {
  const fake = fakeLittleDB();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, flushIntervalMs: 60_000, redact: options.redact });
  const tracer = db.harnessTracer({ harness: "live-spans", captureContent: options.captureContent, traceId: options.traceId });
  const event = async (type: string, metadata: Record<string, unknown> = {}, fields: Partial<HarnessEventLike> = {}) => {
    await tracer.onEvent({ type, sessionId: "session", turnId: "turn-1", timestamp: liveAt, metadata, ...fields });
    await db.flush();
  };
  const spans = () => fake.ingestBatches.flatMap((batch) => (batch as IngestBatch).spans ?? []);
  return { event, spans, fake };
}

async function harnessWith(onEvent: Parameters<typeof createHarness>[0]["onEvent"], preamble?: string) {
  const dir = await mkdtemp(join(tmpdir(), "ldb-tracer-"));
  dirs.push(dir);
  return createHarness({
    host: localHost({ dataDir: dir }),
    model: supportModel(preamble),
    runtime: { bash: false },
    trace: { content: { previewBytes: 65_536 } },
    tools: {
      lookup_order: tool({
        description: "Look an order up.",
        inputSchema: z.object({ orderId: z.string() }),
        execute: async ({ orderId }) => ({ orderId, status: "shipped" }),
      }),
    },
    ...(onEvent === undefined ? {} : { onEvent }),
  });
}

describe("harnessTracer", () => {
  it("records one advisory span per progress check without changing the turn's reply or status", async () => {
    const { event, fake } = recordLiveSpans();
    const type = "harness.progress_check.completed";
    const timestamp = "2026-11-18T00:00:04.000Z";
    const endTime = "2026-11-18T00:00:05.000Z";
    const check = {
      trigger: "schedule", lookedAtStep: 30, appliedAtStep: null, decision: "continue",
      durationMs: 1200, model: "fixture-model", usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, modelCalls: 1 },
      input: "fixture-raw-check-input", output: "fixture-raw-check-output",
    };
    await event("harness.session.started");
    await event("harness.model.responded", { text: "The synthetic worker reply." });
    await event(type, { ...check, status: "answered", decision: "steer", appliedAtStep: 31,
      reason: "The fixture can continue.", note: "Look at the next label." }, { occurrenceId: "check-answered", timestamp });
    await event(type, { ...check, status: "failed", error: { message: "fixture-raw-check-error" } }, { occurrenceId: "check-failed", timestamp });
    const skipped = { ...check, status: "skipped", reason: "cost-cap" };
    await event(type, skipped, { occurrenceId: "check-skipped", timestamp });
    await event(type, skipped, { occurrenceId: "check-skipped", timestamp });
    await event("harness.session.completed", {}, { timestamp: endTime });

    const spans = [...fake.spans.values()];
    expect(spans.filter(span => span.name === "Progress check")).toEqual([
      {
        id: "progress-check:turn-1:check-answered", traceId: liveTraceId, parentId: "turn",
        name: "Progress check", type: "llm", status: "ok", model: "fixture-model",
        startTime: "2026-11-18T00:00:02.800Z", endTime: timestamp,
        usage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4 },
        attributes: { progressCheck: { trigger: "schedule", lookedAtStep: 30, appliedAtStep: 31, status: "answered",
          decision: "steer", reason: "The fixture can continue.", note: "Look at the next label." } },
      },
      {
        id: "progress-check:turn-1:check-failed", traceId: liveTraceId, parentId: "turn",
        name: "Progress check", type: "llm", status: "ok", model: "fixture-model",
        startTime: "2026-11-18T00:00:02.800Z", endTime: timestamp,
        usage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4 },
        attributes: { progressCheck: { trigger: "schedule", lookedAtStep: 30, appliedAtStep: null, status: "failed", decision: "continue" } },
      },
      {
        id: "progress-check:turn-1:check-skipped", traceId: liveTraceId, parentId: "turn",
        name: "Progress check", type: "event", status: "ok", model: "fixture-model",
        startTime: "2026-11-18T00:00:02.800Z", endTime: timestamp,
        attributes: { progressCheck: { trigger: "schedule", lookedAtStep: 30, appliedAtStep: null, status: "skipped",
          decision: "continue", reason: "cost-cap" } },
      },
    ]);
    expect(spans.find(span => span.id === "turn")).toMatchObject({ output: "The synthetic worker reply.", status: "ok" });
    expect(JSON.stringify(fake.ingestBatches)).not.toContain("fixture-raw-check-");
  });

  it("omits progress decision text when trace content capture is off", async () => {
    const { event, fake } = recordLiveSpans({ captureContent: false });
    await event("harness.session.started");
    await event("harness.progress_check.completed", {
      trigger: "repeat", lookedAtStep: 4, appliedAtStep: null,
      status: "answered", decision: "continue", durationMs: 0, model: "fixture-model",
      usage: { inputTokens: 7, outputTokens: 1 }, reason: "fixture-decision-reason", note: "fixture-decision-note",
    }, { occurrenceId: "check" });
    const span = [...fake.spans.values()].find(span => span.name === "Progress check");
    expect(span).toMatchObject({ type: "llm", usage: { inputTokens: 7, outputTokens: 1 },
      attributes: { progressCheck: { trigger: "repeat", lookedAtStep: 4, status: "answered", decision: "continue" } } });
    await event("harness.progress_check.completed", {
      trigger: "schedule", lookedAtStep: 30, appliedAtStep: null, status: "skipped", decision: "continue",
      durationMs: 0, reason: "cost-cap", note: "fixture-decision-note",
    }, { occurrenceId: "skipped" });
    expect([...fake.spans.values()].find(item => item.id === "progress-check:turn-1:skipped")).toMatchObject({
      type: "event", attributes: { progressCheck: { reason: "cost-cap" } },
    });
    expect(JSON.stringify(fake.ingestBatches)).not.toContain("fixture-decision-");
  });

  it("upserts one outcome-only refresh span per occurrence on an open turn", async () => {
    const { event, fake } = recordLiveSpans({ captureContent: false });
    const type = "harness.params.refresh";
    const hidden = "fixture-not-for-export";
    const success = { outcome: "refreshed", source: "page", params: { hidden }, error: { message: hidden }, callback: hidden };
    await event(type, success, { occurrenceId: "before-turn" });
    expect(fake.ingestBatches).toHaveLength(0);

    await event("harness.session.started");
    const initial = fake.ingestBatches.length;
    await event(type, { ...success, source: hidden }, { occurrenceId: "invalid-source" });
    await event(type, { ...success, outcome: hidden }, { occurrenceId: "invalid-outcome" });
    await event(type, success, { eventId: "no-occurrence" });
    await event(type, success, { occurrenceId: "missing-session", sessionId: "other-session" });
    expect(fake.ingestBatches).toHaveLength(initial);

    await event(type, success, { occurrenceId: "page-refresh", eventId: "original" });
    await event(type, success, { occurrenceId: "page-refresh", eventId: "replayed" });
    await event(type, { ...success, outcome: "unavailable" }, { occurrenceId: "unavailable-refresh" });

    const exported = fake.ingestBatches.slice(initial) as IngestBatch[];
    expect(exported).toHaveLength(3);
    expect(exported.every(batch => batch.traces === undefined)).toBe(true);
    expect(exported[0]?.spans).toEqual(exported[1]?.spans);
    expect([...fake.spans.values()].filter(span => span.name === type)).toEqual([
      { traceId: liveTraceId, id: "params-refresh:turn-1:page-refresh", parentId: "turn", name: type, type: "event",
        startTime: liveAt, endTime: liveAt, status: "ok", attributes: { outcome: "refreshed", source: "page" } },
      { traceId: liveTraceId, id: "params-refresh:turn-1:unavailable-refresh", parentId: "turn", name: type, type: "event",
        startTime: liveAt, endTime: liveAt, status: "ok", attributes: { outcome: "unavailable" } },
    ]);
    expect(JSON.stringify(exported)).not.toContain(hidden);

    await event("harness.session.completed");
    const completed = fake.ingestBatches.length;
    await event(type, success, { occurrenceId: "after-turn" });
    expect(fake.ingestBatches).toHaveLength(completed);
  });

  it.each([
    { outcome: "refreshed", enabled: true },
    { outcome: "unavailable", enabled: true },
    { outcome: "refreshed", enabled: false },
  ] as const)("records a shared $outcome refresh only when trace recording is enabled ($enabled)", async ({ outcome, enabled }) => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, flushIntervalMs: 60_000 });
    const tracer = db.harnessTracer({ harness: "refresh-fixture", captureContent: false });
    const observer = vi.fn();
    const callers: Promise<unknown>[] = [];
    const fixtureValue = "fixture-param-or-error";
    const supplier = vi.fn(async () => {
      if (outcome === "unavailable") throw new Error(fixtureValue);
      return { params: { sample: fixtureValue }, source: "page" as const };
    });
    const harness = createHarness({
      host: virtualHost(), model: supportModel(), runtime: { bash: false }, trace: enabled ? {} : false,
      tools: {
        lookup_order: tool({ inputSchema: z.object({ orderId: z.string() }), execute: async (_input, options) => {
          const { refreshParams } = harnessToolContext(options);
          callers.push(refreshParams(), refreshParams());
          await Promise.allSettled(callers);
          return "Complete.";
        } }),
      },
      onEvent: async (event, context) => {
        if (event.type === "harness.params.refresh") observer(event.metadata);
        await tracer.onEvent(event, context);
      },
    });
    const result = await generateHarness({ harness, session: "refresh-session", prompt: "Look up the order.", refreshParams: supplier });
    await tracer.flush();
    const afterFlush = fake.ingestBatches.length;
    await tracer.flush();

    expect(result.status).toBe("completed");
    expect(supplier).toHaveBeenCalledTimes(1);
    expect(callers).toHaveLength(2);
    expect(callers[0]).toBe(callers[1]);
    const attributes = outcome === "refreshed" ? { outcome, source: "page" } : { outcome };
    expect(observer).toHaveBeenCalledExactlyOnceWith(attributes);
    const refreshSpans = [...fake.spans.values()].filter(span => span.name === "harness.params.refresh");
    expect(refreshSpans.map(span => span.attributes)).toEqual(enabled ? [attributes] : []);
    expect(fake.ingestBatches).toHaveLength(afterFlush);
    expect(JSON.stringify(fake.ingestBatches)).not.toContain(fixtureValue);
  });

  it("records stand-in reason, stubbed state and effects on LittleDB tool spans", async () => {
    const { event, fake } = recordLiveSpans({ captureContent: true });
    const call = { toolName: "counter", toolCallId: "c1", input: captured('{"label":"one"}') };
    await event("harness.session.started");
    await event("harness.tool_call.started", call);
    await event("harness.tool_call.succeeded", {
      ...call, effect: "write", stubbed: true, stubReason: "write", output: captured('{"test":true}'),
    });
    await event("harness.tool_call.succeeded", { toolName: "read", toolCallId: "c2", effect: "read" });
    const tools = [...fake.spans.values()].filter(span => span.type === "tool");
    expect(tools).toMatchObject([
      { name: "counter", input: { label: "one" }, output: { test: true },
        attributes: { effect: "write", stubbed: true, stubReason: "write" } },
      { name: "read", attributes: { effect: "read" } },
    ]);
    expect(tools.find(span => span.name === "read")?.attributes).not.toHaveProperty("stubbed");
  });

  it("snapshots userIdFor once for every row of a turn, including a terminal trace update", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    let userId: string | undefined = "  subject_k8v2  ";
    const userIdFor = vi.fn(() => userId);
    const tracer = db.harnessTracer({ harness: "support", userId: "subject_static", userIdFor });
    const event = (type: string, turnId: string, metadata?: HarnessEventLike["metadata"]) =>
      tracer.onEvent({ type, sessionId: "s1", turnId, timestamp: liveAt, metadata });
    await event("harness.session.started", "t1");
    userId = undefined;
    await event("harness.session.started", "t2");
    await db.flush();
    await event("harness.model.called", "t1", {
      request: { messages: [{ role: "user", content: { captured: false, unavailableReason: "storage_limit" } }] },
    });
    await event("harness.session.completed", "t1");
    await event("harness.session.completed", "t2");
    await db.flush();

    expect(userIdFor.mock.calls).toEqual([["s1"], ["s1"]]);
    const rows = fake.ingestBatches.flatMap((batch) => (batch as IngestBatch).traces ?? []);
    const first = rows.filter((row) => row.id === turnTraceId("s1", "t1"));
    expect(first.map((row) => row.userId)).toEqual(["subject_k8v2", "subject_k8v2"]);
    expect(first[1]?.input).toEqual({ unavailable: true, reason: "storage_limit" });
    expect(rows.find((row) => row.id === turnTraceId("s1", "t2"))).not.toHaveProperty("userId");
  });

  it("omits dynamic IDs on an unidentified turn or shared trace and sanitizes resolver errors", async () => {
    const fake = fakeLittleDB();
    const onError = vi.fn();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError });
    const userIdFor = vi.fn(() => { throw new Error("subject_private_h2"); });
    const tracer = db.harnessTracer({ harness: "support", userIdFor });
    const shared = db.harnessTracer({ harness: "support", traceId: "shared_fixture", userIdFor });
    const started = { type: "harness.session.started", sessionId: "s1", timestamp: liveAt };
    await tracer.onEvent(started);
    await shared.onEvent({ ...started, turnId: "t1" });
    await tracer.onEvent({ ...started, turnId: "t2" });
    await db.flush();

    expect(userIdFor).toHaveBeenCalledExactlyOnceWith("s1");
    expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("The trace userId callback failed."), { operation: "trace.userId" });
    const rows = fake.ingestBatches.flatMap((batch) => (batch as IngestBatch).traces ?? []);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).not.toHaveProperty("userId");
  });

  it.each([true, false])("streams turn and step updates in order with captureContent set to %s", async (captureContent) => {
    const { event, spans, fake } = recordLiveSpans({ captureContent });
    const request = { system: captured("System"), messages: [{ role: "user", content: captured("Question") }] };
    const model = { provider: "anthropic.messages", modelId: "fixture-model" };
    const tool = { toolCallId: "call-1", toolName: "lookup", caller: "model" };
    const step1 = { stepId: "step_1", occurrenceId: "occurrence-1" };
    const step2 = { stepId: "step_2", occurrenceId: "occurrence-2" };
    const end = { timestamp: "2026-11-18T00:00:01.000Z" };

    await event("harness.session.started");
    expect(spans()).toEqual([{
      traceId: liveTraceId, id: "turn", name: "turn", type: "agent", status: "running",
      startTime: liveAt, attributes: { sessionId: "session", turnId: "turn-1" },
    }]);
    await event("harness.model.called", { stepNumber: 1, request, model }, step1);
    await event("harness.model.responded", { text: "Checking.", usage, finishReason: "tool-calls" }, { ...step1, ...end });
    await event("harness.tool_call.started", { ...tool, input: captured('{"item":1}') });
    await event("harness.tool_call.succeeded", { ...tool, input: captured('{"item":1}'), output: captured('{"found":true}'), durationMs: 1000 }, end);
    await event("harness.model.called", { stepNumber: 2, request, model }, step2);
    await event("harness.model.responded", { text: "Found it.", usage, finishReason: "stop" }, { ...step2, ...end });
    await event("harness.session.completed", {}, end);

    const rows = spans();
    expect(rows.map(({ id, status }) => [id, status])).toEqual([
      ["turn", "running"],
      ...(captureContent ? [["turn", "running"]] : []),
      ["llm:turn-1:occurrence-1", "running"],
      ["llm:turn-1:occurrence-1", "ok"],
      ["tool:turn-1:call-1", "running"],
      ["tool:turn-1:call-1", "ok"],
      ["llm:turn-1:occurrence-2", "running"],
      ["llm:turn-1:occurrence-2", "ok"],
      ["turn", "ok"],
    ]);
    const [first, lookup, second] = rows.filter(({ status, type }) => status === "running" && type !== "agent");
    expect(first).toMatchObject({ model: "fixture-model", provider: "anthropic", attributes: { step: 1 }, startTime: liveAt, parentId: "turn" });
    expect(lookup).toMatchObject({ attributes: { toolCallId: "call-1", caller: "model" }, parentId: "turn" });
    expect(second).toMatchObject({ attributes: { step: 2 } });
    for (const row of rows.filter(({ status }) => status === "running")) {
      expect(row).not.toHaveProperty("endTime");
      expect(row).not.toHaveProperty("output");
    }
    for (const row of rows.filter(({ status, type }) => status === "ok" && type !== "agent")) {
      expect(row).not.toHaveProperty("input");
      expect(row.endTime).toBe(end.timestamp);
    }
    if (captureContent) {
      expect(rows[1]).toMatchObject({ input: "Question" });
      expect(first?.input).toEqual({ system: "System", messages: [{ role: "user", content: "Question" }] });
      expect(lookup?.input).toEqual({ item: 1 });
      expect(rows.at(-1)).toMatchObject({ input: "Question", output: "Checking.\n\nFound it." });
      expect(fake.spansOf(liveTraceId).find(({ type }) => type === "tool")).toMatchObject({
        input: { item: 1 }, output: { found: true }, attributes: { durationMs: 1000 },
      });
    } else {
      expect(rows.every((row) => !Object.hasOwn(row, "input") && !Object.hasOwn(row, "output"))).toBe(true);
    }
  });

  it("redacts the new input rows and leaves model response reasoning until completion", async () => {
    const inputMarker = "fixture-private-input";
    const reasoningMarker = "fixture-private-response";
    const maskedReasoning = "[masked-response]";
    const { event, spans, fake } = recordLiveSpans({
      redact: redactStrings((text) => text.replaceAll(inputMarker, "[masked]").replaceAll(reasoningMarker, maskedReasoning)),
    });
    const request = { messages: [{ role: "user", content: captured(inputMarker) }] };
    // Flush the first turn row before model.called adds input to the same span.
    await event("harness.session.started");
    await event("harness.model.called", { request, stepNumber: 1, reasoning: captured(reasoningMarker) });
    await event("harness.tool_call.started", { toolCallId: "call", toolName: "lookup", input: { query: inputMarker } });
    const running = spans();
    expect(running).toMatchObject([
      { id: "turn", type: "agent", status: "running" },
      { id: "turn", type: "agent", status: "running", input: "[masked]" },
      { id: "llm:turn-1:step_1", type: "llm", status: "running", input: { messages: [{ role: "user", content: "[masked]" }] } },
      { id: "tool:turn-1:call", type: "tool", status: "running", input: { query: "[masked]" } },
    ]);
    expect(running[0]).not.toHaveProperty("input");
    const beforeResponse = JSON.stringify(fake.ingestBatches);
    expect(beforeResponse).not.toContain(inputMarker);
    expect(beforeResponse).not.toContain(reasoningMarker);
    expect(beforeResponse).not.toContain(maskedReasoning);
    expect(beforeResponse).not.toContain("reasoning");

    await event("harness.model.responded", { stepNumber: 1, text: "Reply", reasoning: captured(reasoningMarker) });
    const completed = spans().at(-1);
    expect(completed).toMatchObject({ id: "llm:turn-1:step_1", type: "llm", status: "ok", output: { reasoning: maskedReasoning } });
    expect(completed).not.toHaveProperty("input");
    const afterResponse = JSON.stringify(fake.ingestBatches);
    expect(afterResponse).not.toContain(inputMarker);
    expect(afterResponse).not.toContain(reasoningMarker);
  });

  it("keeps full inputs on forced closures when the turn aborts", async () => {
    const { event, spans } = recordLiveSpans();
    const step = { occurrenceId: "interrupted-model" };
    const model = { provider: "anthropic.messages", modelId: "fixture-model" };
    await event("harness.model.called", { stepNumber: 1, model, request: { system: captured("System") } }, step);
    await event("harness.tool_call.started", { caller: "code", toolCallId: "interrupted-tool", toolName: "lookup", input: { item: 1 } });
    const timestamp = "2026-11-18T00:00:01.000Z";
    await event("harness.session.failed", { error: { name: "AbortError", message: "Fixture aborted" } }, { timestamp });

    expect(spans().slice(-3)).toMatchObject([
      { id: "llm:turn-1:interrupted-model", status: "error", startTime: liveAt, endTime: timestamp,
        model: "fixture-model", provider: "anthropic", attributes: { step: 1 }, input: { system: "System", messages: [] },
        error: { message: "Unfinished when the turn ended." } },
      { id: "tool:turn-1:interrupted-tool", status: "error", startTime: liveAt, endTime: timestamp,
        attributes: { caller: "code", toolCallId: "interrupted-tool" }, input: { item: 1 },
        error: { message: "Unfinished when the turn ended." } },
      { id: "turn", status: "error", startTime: liveAt, endTime: timestamp, error: { type: "AbortError", message: "Fixture aborted" } },
    ]);
  });

  it("omits input when a started step fails and retains input on a replayed terminal-only tool event", async () => {
    const { event, spans } = recordLiveSpans();
    const model = { provider: "anthropic.messages", modelId: "fixture-model" };
    await event("harness.model.called", { stepNumber: 1, model, request: { system: captured("System") } });
    await event("harness.model.failed", { stepNumber: 1, error: { name: "FixtureError", message: "Model failed" } });
    const tool = { toolCallId: "failed-call", toolName: "lookup", input: { item: 1 } };
    await event("harness.tool_call.started", tool);
    await event("harness.tool_call.failed", { ...tool, error: { name: "FixtureError", message: "Tool failed" } });
    await event("harness.tool_call.succeeded", { ...tool, toolCallId: "replayed-call", output: "Recovered" });
    const [llm, failedTool, replayedTool] = spans().filter(({ status }) => status !== "running");
    expect(llm).toMatchObject({ status: "error", type: "llm", error: { type: "FixtureError", message: "Model failed" } });
    expect(failedTool).toMatchObject({ status: "error", type: "tool", error: { type: "FixtureError", message: "Tool failed" } });
    expect(llm).not.toHaveProperty("input");
    expect(failedTool).not.toHaveProperty("input");
    expect(replayedTool).toMatchObject({ status: "ok", type: "tool", input: { item: 1 }, output: "Recovered" });
  });

  it("puts the tools a script called below the bash command that ran it", async () => {
    const { event, spans } = recordLiveSpans();
    const inner = { toolName: "lookup", caller: "runtime", parentToolCallId: "script" };
    await event("harness.tool_call.started", { toolCallId: "script", toolName: "bash" });
    await event("harness.tool_call.started", { toolCallId: "one", ...inner });
    await event("harness.tool_call.succeeded", { toolCallId: "one", ...inner });
    await event("harness.tool_call.succeeded", { toolCallId: "script", toolName: "bash" });
    // A replay can deliver just the end of a call.
    await event("harness.tool_call.failed", { toolCallId: "two", ...inner });
    const [bash] = spans().filter(({ name }) => name === "bash");
    expect(bash).not.toMatchObject({ parentId: bash!.id });
    expect(spans().filter(({ name }) => name === "lookup").map(({ parentId, status }) => [parentId, status])).toEqual([
      [bash!.id, "running"], [bash!.id, "ok"], [bash!.id, "error"],
    ]);
  });

  it("keeps the shared root lifecycle and turn hierarchy across live updates", async () => {
    const { event, spans } = recordLiveSpans({ traceId: "shared" });
    await event("harness.session.started");
    expect(spans()).toEqual([]);
    await event("harness.model.called", { stepNumber: 1, request: { messages: [{ role: "user", content: captured("First") }] } });
    await event("harness.model.responded", { stepNumber: 1, text: "First answer" });
    await event("harness.session.completed");
    const next = { turnId: "turn-2", timestamp: "2026-11-18T00:00:02.000Z" };
    await event("harness.session.started", {}, next);
    await event("harness.model.called", { stepNumber: 1, request: { messages: [{ role: "user", content: captured("Second") }] } }, next);
    await event("harness.model.responded", { stepNumber: 1, text: "Second answer" }, next);
    await event("harness.session.completed", {}, next);
    expect(spans().filter(({ type }) => type === "agent")).toEqual([
      { traceId: "shared", id: "root", name: "session", type: "agent", status: "running", startTime: liveAt, input: "First", attributes: { sessionId: "session" } },
      { traceId: "shared", id: "turn:turn-1", parentId: "root", name: "turn", type: "agent", status: "ok", startTime: liveAt, endTime: liveAt,
        input: "First", output: "First answer", attributes: { sessionId: "session", turnId: "turn-1" } },
      { traceId: "shared", id: "root", name: "session", type: "agent", status: "ok", startTime: liveAt, endTime: liveAt,
        input: "First", output: "First answer", attributes: { sessionId: "session" } },
      { traceId: "shared", id: "turn:turn-2", parentId: "root", name: "turn", type: "agent", status: "ok", startTime: next.timestamp, endTime: next.timestamp,
        input: "Second", output: "Second answer", attributes: { sessionId: "session", turnId: "turn-2" } },
      { traceId: "shared", id: "root", name: "session", type: "agent", status: "ok", startTime: liveAt, endTime: next.timestamp,
        input: "First", output: "Second answer", attributes: { sessionId: "session" } },
    ]);
    expect(spans().filter(({ type, status }) => type === "llm" && status === "running").map(({ parentId }) => parentId)).toEqual(["turn:turn-1", "turn:turn-2"]);
  });

  it.each(["界", "x"])("retains the legacy default preview visible to LittleDB for %s text", async character => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "default-preview" });
    const dir = await mkdtemp(join(tmpdir(), "ldb-tracer-preview-"));
    dirs.push(dir);
    const harness = createHarness({
      host: localHost({ dataDir: dir }), runtime: { bash: false }, onEvent: tracer.onEvent,
      model: new MockLanguageModelV3({ doGenerate: async () => ({
        content: [{ type: "text", text: character.repeat(700) }],
        finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
      }) }),
    });
    await generateHarness({ harness, session: "default-preview", prompt: "Reply." });
    await db.flush();
    const spans = fake.spansOf(tracer.traceIdFor("default-preview")!);
    expect(spans.find(span => span.type === "agent")?.output).toBe(character.repeat(512));
    expect(spans.find(span => span.type === "llm")?.output).toMatchObject({ text: character.repeat(512) });
  });

  it("sends each turn as a trace: the turn, its model calls and its tool calls", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({
      harness: "support",
      resolution: { versionId: "ver_7", mode: "trial" },
      userId: "u1",
      tags: ["test"],
    });
    const harness = await harnessWith(tracer.onEvent);
    await generateHarness({ harness, session: "sess_1", prompt: "Where is order A1?" });
    await db.flush();

    const traceId = tracer.traceIdFor("sess_1");
    expect(traceId).toBeDefined();
    expect(traceId).toMatch(/^lh_[0-9a-f]{32}$/u);
    expect(fake.traces.get(traceId!)).toMatchObject({
      kind: "turn",
      harness: "support",
      versionId: "ver_7",
      sessionId: "sess_1",
      userId: "u1",
      environment: "trial",
      tags: ["test"],
    });

    const spans = fake.spansOf(traceId!);
    const root = spans.find((span) => span.id === "turn");
    expect(root).toMatchObject({ type: "agent", status: "ok", input: "Where is order A1?", output: "Your order A1 shipped." });
    expect(root?.parentId).toBeUndefined();

    const llm = spans.filter((span) => span.type === "llm");
    expect(llm).toHaveLength(2);
    expect(llm.every((span) => span.parentId === "turn" && span.status === "ok")).toBe(true);
    expect(llm[0]).toMatchObject({
      model: "claude-test",
      provider: "anthropic",
      usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 700, cacheWriteTokens: 100 },
    });
    const first = llm.find((span) => (span.output as { toolCalls?: unknown[] }).toolCalls !== undefined);
    expect(first?.output).toMatchObject({ toolCalls: [{ toolName: "lookup_order", input: { orderId: "A1" } }] });
    expect(JSON.stringify(first?.input)).toContain("Where is order A1?");

    const toolSpan = spans.find((span) => span.type === "tool");
    expect(toolSpan).toMatchObject({
      name: "lookup_order",
      parentId: "turn",
      status: "ok",
      input: { orderId: "A1" },
      output: { orderId: "A1", status: "shipped" },
    });
    expect(fake.spans.size).toBe(spans.length);
  });

  it.each([true, false])("records each invalid call once with content capture set to %s", async (captureContent) => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, flushIntervalMs: 60_000 });
    const tracer = db.harnessTracer({ harness: "invalid-calls", captureContent });
    const at = "2026-11-18T00:00:00.000Z";
    const event = (type: string, metadata: Record<string, unknown> = {}): HarnessEventLike => ({
      type, metadata, sessionId: "s", turnId: "t", stepId: "step_1", timestamp: at,
    });
    const input = { query: "synthetic input" };
    const query = { captured: true, preview: JSON.stringify(input) };
    const unknownTool = {
      toolName: "lookup_patient", toolCallId: "missing", invalid: true, input: query,
      error: { name: "AI_NoSuchToolError", message: "The model requested an unavailable tool." },
    };
    const invalidInput = {
      toolName: "lookup_order", toolCallId: "bad", invalid: true, input: query,
      error: { name: "AI_InvalidToolInputError", message: "Expected a number, received synthetic input." },
    };
    const response = event("harness.model.responded", {
      stepNumber: 1,
      text: "",
      reasoning: { captured: true, preview: "Synthetic reasoning", mediaType: "text/plain" },
      toolCalls: [unknownTool, invalidInput, invalidInput],
      usage: { outputTokens: 7, outputTokenDetails: { reasoningTokens: 4 } },
    });
    const hookMetadata = { toolCallId: "bad", toolName: "lookup_order", input: query };
    await tracer.onEvent(event("harness.tool_call.started", hookMetadata));
    await tracer.onEvent(response);
    await tracer.onEvent(response);
    await db.flush();
    await tracer.onEvent(event("harness.tool_call.started", hookMetadata));
    await tracer.onEvent(event("harness.tool_call.succeeded", hookMetadata));
    await tracer.onEvent({ ...event("harness.model.responded", { text: "Answer" }), stepId: "step_2" });
    await tracer.onEvent(event("harness.session.completed"));
    await tracer.onEvent(event("harness.tool_call.failed", hookMetadata));

    await db.flush();
    const sent = fake.ingestBatches.flatMap((batch) => (batch as IngestBatch).spans ?? []);
    const tools = sent.filter((span) => span.type === "tool");
    expect(tools).toHaveLength(2);
    expect(tools).toEqual([
      { traceId: turnTraceId("s", "t"), id: "tool:t:bad", name: "lookup_order", type: "tool", status: "error",
        parentId: "turn", startTime: at, endTime: at, ...(captureContent ? { input } : {}),
        error: { type: "InvalidToolInputError", message: captureContent ? invalidInput.error.message : "Tool input failed validation." },
        attributes: { toolCallId: "bad", invalidToolCall: "invalid_input", step: 1 } },
      { traceId: turnTraceId("s", "t"), id: "tool:t:missing", name: "lookup_patient", type: "tool", status: "error",
        parentId: "turn", startTime: at, endTime: at, ...(captureContent ? { input } : {}),
        error: { type: "NoSuchToolError", message: unknownTool.error.message },
        attributes: { toolCallId: "missing", invalidToolCall: "unknown_tool", step: 1 } },
    ]);
    const llm = sent.find((span) => span.type === "llm");
    const turn = sent.filter((span) => span.id === "turn").at(-1);
    expect(llm).toMatchObject({ status: "ok", usage: { outputTokens: 7, reasoningTokens: 4 } });
    expect(turn).toMatchObject({ status: "ok" });
    if (captureContent) {
      expect(llm?.output).toMatchObject({
        text: "", reasoning: "Synthetic reasoning",
        toolCalls: [{ toolName: "lookup_patient", input, invalid: true }, { toolName: "lookup_order", input, invalid: true },
          { toolName: "lookup_order", input, invalid: true }],
      });
      expect(turn?.output).toBe("Answer");
    } else {
      expect(llm).not.toHaveProperty("output");
      expect(turn).not.toHaveProperty("output");
      expect(JSON.stringify(sent)).not.toContain("synthetic input");
      expect(JSON.stringify(sent)).not.toContain("Synthetic reasoning");
    }
  });

  it("exports a refused tool once when the refusal reaches the wire before duplicate hooks", async () => {
    const { event, spans } = recordLiveSpans();
    const call = { toolCallId: "refused-call", toolName: "lookup", caller: "model", input: captured('{"item":') };
    const protectedInput = { ...call.input, previewTruncated: true, truncated: true };
    const invalidCall = {
      ...call, input: protectedInput, invalid: true,
      error: { name: "AI_InvalidToolInputError", message: "Fixture message with withheld input" },
    };
    await event("harness.model.called", { stepNumber: 1 });
    await event("harness.model.responded", { stepNumber: 1, text: "Reply", toolCalls: [invalidCall, invalidCall] });
    await event("harness.tool_call.started", call);
    await event("harness.tool_call.failed", call);
    await event("harness.session.completed");
    const tools = spans().filter(({ type }) => type === "tool");
    expect(tools).toEqual([{
      traceId: liveTraceId, id: "tool:turn-1:refused-call", parentId: "turn",
      name: "lookup", type: "tool", status: "error", startTime: liveAt, endTime: liveAt,
      input: '{"item":', attributes: { toolCallId: "refused-call", invalidToolCall: "invalid_input", step: 1, truncated: true },
      error: { type: "InvalidToolInputError", message: "Tool input failed validation." },
    }]);
    expect(JSON.stringify(spans())).not.toContain("Fixture message with withheld input");
  });

  it("reads captured reasoning parts and handles truncated, disabled and unavailable reasoning", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "reasoning" });
    const at = "2026-11-18T00:00:00.000Z";
    const cases = [
      {
        reasoning: { captured: true, mediaType: "application/json", preview: JSON.stringify([
          { type: "reasoning", text: "First thought" }, { type: "reasoning", text: "Second thought" },
        ]) },
        output: { text: "Reply", reasoning: "First thought\n\nSecond thought" },
        attributes: {},
      },
      {
        reasoning: { captured: true, preview: "Short preview", truncated: true },
        output: { text: "Reply", reasoning: "Short preview" },
        attributes: { truncated: true },
      },
      {
        reasoning: { captured: false, preview: "Hidden thinking" },
        output: { text: "Reply" },
        attributes: {},
      },
      {
        reasoning: { captured: false, unavailableReason: "storage_limit", bytes: 123, storageLimitBytes: 100, preview: "Hidden thinking" },
        output: { text: "Reply" },
        attributes: { truncated: true, contentUnavailable: {
          reasoning: { unavailable: true, reason: "storage_limit", bytes: 123, storageLimitBytes: 100 },
        } },
      },
    ];
    for (const [i, fixture] of cases.entries()) {
      const turnId = String(i);
      const common = { sessionId: "s", turnId, timestamp: at };
      await tracer.onEvent({ type: "harness.model.responded", ...common, metadata: { text: "Reply", reasoning: fixture.reasoning } });
      await tracer.onEvent({ type: "harness.session.completed", ...common });
    }
    await db.flush();
    for (const [i, fixture] of cases.entries()) {
      const spans = fake.spansOf(turnTraceId("s", String(i)));
      expect(spans.find((span) => span.type === "llm")).toMatchObject({ attributes: fixture.attributes });
      expect(spans.find((span) => span.type === "llm")?.output).toEqual(fixture.output);
      expect(spans.find((span) => span.type === "agent")?.output).toBe("Reply");
    }
  });

  it("takes as the turn's output everything it said, including text written before a tool call", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "support" });
    const harness = await harnessWith(tracer.onEvent, "Let me look that up.");
    await generateHarness({ harness, session: "sess_said", prompt: "Where is order A1?" });
    await db.flush();

    const root = fake.spansOf(tracer.traceIdFor("sess_said")!).find((span) => span.id === "turn");
    expect(root?.output).toBe("Let me look that up.\n\nYour order A1 shipped.");
  });

  it("gives each turn its own trace, and keeps a session's traces in order", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "support" });
    const harness = await harnessWith(tracer.onEvent);
    await generateHarness({ harness, session: "sess_2", prompt: "Hi" });
    await generateHarness({ harness, session: "sess_2", prompt: "And order A1?" });
    await db.flush();
    const ids = tracer.traceIdsFor("sess_2");
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(fake.traces.get(ids[0]!)?.environment).toBe("production");
    expect(fake.spansOf(ids[1]!).find((s) => s.id === "turn")?.input).toBe("And order A1?");
  });

  it("puts every turn in one trace under a root span when given a trace id", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({
      harness: "support",
      traceId: "exp_run_1",
      versionId: "ver_9",
      environment: "experiment",
      experimentId: "exp_1",
      datasetItemId: "itm_1",
    });
    const harness = await harnessWith(tracer.onEvent);
    await generateHarness({ harness, session: "episode", prompt: "First" });
    await generateHarness({ harness, session: "episode", prompt: "Second" });
    await db.flush();

    expect([...fake.traces.keys()]).toEqual(["exp_run_1"]);
    expect(fake.traces.get("exp_run_1")).toMatchObject({ kind: "experiment", experimentId: "exp_1", datasetItemId: "itm_1", versionId: "ver_9" });
    const spans = fake.spansOf("exp_run_1");
    const root = spans.find((span) => span.id === "root");
    expect(root).toMatchObject({ name: "session", status: "ok", input: "First", output: "Your order A1 shipped." });
    const turns = spans.filter((span) => span.type === "agent" && span.id !== "root");
    expect(turns).toHaveLength(2);
    expect(turns.every((span) => span.parentId === "root")).toBe(true);
    const llm = spans.filter((span) => span.type === "llm");
    expect(new Set(llm.map((span) => span.parentId))).toEqual(new Set(turns.map((t) => t.id)));
  });

  it("gives back the trace of a turn from its turn id, as the tracer wrote it", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "support" });
    let turnId: string | undefined;
    const harness = await harnessWith(async (event) => {
      turnId ??= event.turnId;
      await tracer.onEvent(event);
    });
    await generateHarness({ harness, session: "sess_3", prompt: "Hi" });
    await db.flush();
    expect(turnId).toBeDefined();
    expect(tracer.traceIdForTurn("sess_3", turnId!)).toBe(tracer.traceIdFor("sess_3"));
    expect(tracer.traceIdForTurn("sess_3", turnId!)).toBe(turnTraceId("sess_3", turnId!));
    expect(fake.traces.has(tracer.traceIdForTurn("sess_3", turnId!))).toBe(true);

    const custom = db.harnessTracer({ harness: "support", traceIdFor: (sessionId, turn) => `mine_${sessionId}_${turn}` });
    expect(custom.traceIdForTurn("s", "t")).toBe("mine_s_t");
    expect(db.harnessTracer({ harness: "support", traceId: "exp_run_2" }).traceIdForTurn("s", "t")).toBe("exp_run_2");
  });

  it("puts how the turn started on its trace", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "support" });
    const harness = await harnessWith(tracer.onEvent);
    await generateHarness({
      harness,
      session: "wa_1",
      prompt: "Where is order A1?",
      trigger: { kind: "message", source: "whatsapp", from: "+15550100", label: "x".repeat(600) },
    });
    await generateHarness({ harness, session: "wa_1", prompt: "Thanks" });
    await db.flush();

    const [first, second] = tracer.traceIdsFor("wa_1");
    expect(fake.traces.get(first!)?.trigger).toEqual({
      kind: "message",
      source: "whatsapp",
      from: "+15550100",
      label: `${"x".repeat(499)}…`,
    });
    // A turn started from the app's own code has no trigger.
    expect(fake.traces.get(second!)?.trigger).toBeUndefined();
  });

  it("puts the trigger on the turn's trace when an earlier event already began the turn", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "support" });
    const at = new Date().toISOString();
    await tracer.onEvent({ type: "harness.model.called", sessionId: "s", turnId: "t", timestamp: at, metadata: { stepNumber: 1 } });
    await tracer.onEvent({
      type: "harness.session.started",
      sessionId: "s",
      turnId: "t",
      timestamp: at,
      metadata: { triggerKind: "schedule", triggerSource: "morning", triggerLabel: "Work the backlog", other: 1 },
    });
    await db.flush();
    expect(fake.traces.get(turnTraceId("s", "t"))).toMatchObject({
      kind: "turn",
      sessionId: "s",
      trigger: { kind: "schedule", source: "morning", label: "Work the backlog" },
    });
  });

  it("leaves content out when asked, and never throws from onEvent", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError: () => {} });
    const tracer = db.harnessTracer({ harness: "support", captureContent: false });
    const harness = await harnessWith(tracer.onEvent);
    await generateHarness({ harness, session: "private", prompt: "secret question" });
    await tracer.onEvent({ type: "harness.model.called", sessionId: "x", timestamp: "not a date", metadata: { request: 42 } } as never);
    await db.flush();
    const sent = JSON.stringify([...fake.spans.values()]);
    expect(sent).not.toContain("secret question");
    expect(sent).not.toContain("shipped");
    expect(turnTraceId("a", "b")).toBe(turnTraceId("a", "b"));
  });
});

describe("memory a step touched", () => {
  it("reads a bash command's memory paths, a search's hits, a glob's files and what the command changed", async () => {
    const spans: SpanInput[] = [];
    const links = createMemoryLinks();
    const tracer = createHarnessTracer(
      { harness: "desk" },
      { exporter: { enqueue: (batch: { spans: SpanInput[] }) => spans.push(...batch.spans) } as never, onError: () => {}, memoryLinks: links },
    );
    links.loaded("s1", "/persistent/org/rules", {
      layer: "org",
      space: "rules",
      writable: true,
      files: 3,
      revisions: { "a.md": "mrev_a", "lessons/b.md": "mrev_b", "lessons/c.md": "mrev_c" },
    });
    const event = (type: string, metadata: Record<string, unknown>) =>
      tracer.onEvent({ type, sessionId: "s1", turnId: "t1", timestamp: "2026-10-21T08:00:00.000Z", metadata });

    await event("harness.session.started", {});
    await event("harness.tool_call.started", { toolName: "bash", toolCallId: "c1", input: { command: "cat /persistent/org/rules/a.md; grep -rn self /persistent/org/rules/lessons" } });
    await event("harness.tool_call.succeeded", { toolName: "bash", toolCallId: "c1", output: { stdout: "/persistent/org/rules/lessons/b.md:2:self-employed\n", stderr: "", exitCode: 0 } });
    await event("harness.tool_call.started", { toolName: "bash", toolCallId: "c2", input: { command: "cat /persistent/org/rules/lessons/*.md && printf hi > /persistent/org/rules/new.md; cat /persistent/org/rulesbook.md" } });
    await event("harness.file.created", { path: "/persistent/org/rules/new.md", source: "tool" });
    await event("harness.tool_call.succeeded", { toolName: "bash", toolCallId: "c2", output: { stdout: "", stderr: "", exitCode: 0 } });
    await event("harness.tool_call.started", { toolName: "bash", toolCallId: "c3", input: { command: "ls /tmp" } });
    await event("harness.tool_call.succeeded", { toolName: "bash", toolCallId: "c3", output: { stdout: "", stderr: "", exitCode: 0 } });

    const [searched, wrote, elsewhere] = spans.filter((s) => s.type === "tool" && s.status === "ok");
    expect(searched?.attributes?.memoryAccess).toEqual({
      how: "command",
      files: [
        { layer: "org", space: "rules", path: "a.md", op: "read", revision: "mrev_a" },
        { layer: "org", space: "rules", path: "lessons/b.md", op: "read", revision: "mrev_b" },
      ],
      listed: ["rules"],
    });
    // `rulesbook.md` is next to the memory, not in it.
    expect(wrote?.attributes?.memoryAccess).toEqual({
      how: "command",
      files: [
        { layer: "org", space: "rules", path: "lessons/b.md", op: "read", revision: "mrev_b" },
        { layer: "org", space: "rules", path: "lessons/c.md", op: "read", revision: "mrev_c" },
        { layer: "org", space: "rules", path: "new.md", op: "write" },
      ],
    });
    expect(elsewhere?.attributes?.memoryAccess).toBeUndefined();
    // The store asks which step wrote each file, once.
    expect(links.takeSteps("s1", "/persistent/org/rules")).toEqual({ "new.md": wrote!.id });
    expect(links.takeSteps("s1", "/persistent/org/rules")).toEqual({});
  });

  it("tells a note a command wrote or deleted from one it read, on a host without file events", async () => {
    const spans: SpanInput[] = [];
    const links = createMemoryLinks();
    const tracer = createHarnessTracer(
      { harness: "desk" },
      { exporter: { enqueue: (batch: { spans: SpanInput[] }) => spans.push(...batch.spans) } as never, onError: () => {}, memoryLinks: links },
    );
    const team = "/persistent/memory/team", rules = "/persistent/memory/rules";
    links.loaded("s1", team, { layer: "org", space: "team", writable: true, files: 3, revisions: { "a.md": "mrev_a", "old/b.md": "mrev_b", "old/c.md": "mrev_c" } });
    links.loaded("s1", rules, { layer: "org", space: "rules", writable: false, files: 1, revisions: { "r.md": "mrev_r" } });
    const touched = async (command: string) => {
      const step = { sessionId: "s1", turnId: "t1", timestamp: "2026-10-21T08:00:00.000Z" };
      await tracer.onEvent({ ...step, type: "harness.tool_call.started", metadata: { toolName: "bash", toolCallId: command, input: { command } } });
      await tracer.onEvent({ ...step, type: "harness.tool_call.succeeded", metadata: { toolName: "bash", toolCallId: command, output: { stdout: "", stderr: "", exitCode: 0 } } });
      const access = spans.filter((s) => s.type === "tool" && s.status === "ok").at(-1)?.attributes?.memoryAccess as { files: { op: string; path: string }[]; listed?: string[] } | undefined;
      return [...(access?.files ?? []).map((f) => `${f.op} ${f.path}`), ...(access?.listed ?? []).map((l) => `list ${l}`)];
    };
    await tracer.onEvent({ type: "harness.session.started", sessionId: "s1", turnId: "t1", timestamp: "2026-10-21T08:00:00.000Z", metadata: {} });

    expect(await touched(`cat > ${team}/new.md <<'EOF'\nThe spare trolley is behind door 3.\nEOF`)).toEqual(["write new.md"]);
    expect(await touched(`echo hi >>"${team}/a.md"`)).toEqual(["write a.md"]);
    expect(await touched(`cat ${team}/a.md > /session/copy.md`)).toEqual(["read a.md"]);
    expect(await touched(`cat ${team}/a.md; echo hi | tee -a ${team}/a.md`)).toEqual(["write a.md"]);
    expect(await touched(`sed -i 's/one/two/' ${team}/a.md && sed -n 1,5p ${team}/old/b.md`)).toEqual(["write a.md", "read old/b.md"]);
    expect(await touched(`sed -n '/spare-bin/p' ${team}/a.md`)).toEqual(["read a.md"]);
    expect(await touched(`rm -f ${team}/a.md ${team}/old/*`)).toEqual(["delete a.md", "delete old/b.md", "delete old/c.md"]);
    expect(await touched(`rm -r ${team}/old; ls ${team}`)).toEqual(["delete old/b.md", "delete old/c.md", "list team"]);
    expect(await touched(`echo "see -> ${team}/a.md"`)).toEqual(["read a.md"]);
    // A folder the turn may only read refuses the change, so the step did neither.
    expect(await touched(`echo hi > ${rules}/r.md`)).toEqual([]);
    expect(await touched(`cat ${rules}/r.md`)).toEqual(["read r.md"]);
  });

  // --- Refocus decision 5: the tier a turn reached and what its sandbox cost, per trace ---

  it("puts the harness's runtime usage on the turn's trace row, with the vCPU-seconds worked out", async () => {
    const traces: TraceInput[] = [];
    const tracer = createHarnessTracer(
      { harness: "desk" },
      { exporter: { enqueue: (batch: { traces?: TraceInput[] }) => traces.push(...(batch.traces ?? [])) } as never, onError: () => {} },
    );
    const event = (type: string, metadata: Record<string, unknown>, turnId = "t1") =>
      tracer.onEvent({ type, sessionId: "s1", turnId, timestamp: "2026-10-21T08:00:00.000Z", metadata });

    await event("harness.session.started", {});
    await event("harness.runtime.usage", {
      tier: "next-tier",
      commands: { tier0: 2, nextTier: 3, denied: 0 },
      escalations: 1,
      sandbox: { provider: "cloudflare-sandbox", instanceType: "standard-1", vcpu: 0.5, memoryGiB: 4, diskGB: 8, activeMs: 300_000, awakeMs: 900_000, costUsd: 0.0125 },
    });
    await event("harness.session.completed", {});

    expect(traces).toHaveLength(2);
    expect(traces[0]?.compute).toBeUndefined();
    expect(traces[1]).toMatchObject({
      id: turnTraceId("s1", "t1"),
      harness: "desk",
      compute: {
        tier: "next-tier",
        provider: "cloudflare-sandbox",
        instanceType: "standard-1",
        vcpu: 0.5,
        memoryGiB: 4,
        activeMs: 300_000,
        awakeMs: 900_000,
        vcpuSeconds: 150,
        costUsd: 0.0125,
      },
    });

    // An older harness that sends the usage after the turn closed still updates the row,
    // without reopening the turn.
    await event("harness.runtime.usage", { tier: "tier-0", commands: { tier0: 1, nextTier: 0, denied: 0 }, escalations: 0, sandbox: { provider: "just-bash", activeMs: 7 } });
    expect(traces).toHaveLength(3);
    expect(traces[2]).toEqual({ id: turnTraceId("s1", "t1"), startTime: "2026-10-21T08:00:00.000Z", compute: { tier: "tier-0", provider: "just-bash", activeMs: 7 } });
    expect(tracer.traceIdsFor("s1")).toEqual([turnTraceId("s1", "t1")]);

    // An event the contract would refuse is dropped rather than refusing the batch.
    await event("harness.session.started", {}, "t2");
    await event("harness.runtime.usage", { tier: "tier-7", sandbox: { provider: "x", activeMs: 1 } }, "t2");
    await event("harness.runtime.usage", { tier: "tier-0", sandbox: { provider: "x" } }, "t2");
    expect(traces.filter((t) => t.id === turnTraceId("s1", "t2"))).toHaveLength(1);
  });

  it("maps usage metadata within the contract's limits", () => {
    expect(toLittleDBCompute({ tier: "tier-0", sandbox: { provider: "just-bash", activeMs: 12.5 } })).toEqual({ tier: "tier-0", provider: "just-bash", activeMs: 12.5 });
    expect(toLittleDBCompute({ tier: "next-tier", sandbox: { provider: "p", activeMs: 2000, vcpu: 2, awakeMs: -1, costUsd: Number.NaN, instanceType: "" } })).toEqual({
      tier: "next-tier",
      provider: "p",
      vcpu: 2,
      activeMs: 2000,
      vcpuSeconds: 4,
    });
    expect(toLittleDBCompute(undefined)).toBeUndefined();
    expect(toLittleDBCompute({ tier: "tier-0" })).toBeUndefined();
  });

  it("records a turn on the folder tier as Tier 0 on just-bash, end to end", async () => {
    const fake = fakeLittleDB();
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
    const tracer = db.harnessTracer({ harness: "shell" });
    const dir = await mkdtemp(join(tmpdir(), "ldb-tracer-"));
    dirs.push(dir);
    let calls = 0;
    const harness = createHarness({
      host: localHost({ dataDir: dir }),
      model: new MockLanguageModelV3({
        provider: "anthropic.messages",
        modelId: "claude-test",
        doGenerate: async () => {
          calls += 1;
          return calls === 1
            ? {
                content: [{ type: "tool-call", toolCallId: "call_1", toolName: "bash", input: JSON.stringify({ command: "echo hi > /session/hi.txt" }) }],
                finishReason: { unified: "tool-calls", raw: "tool_use" },
                usage,
                warnings: [],
              }
            : { content: [{ type: "text", text: "Done." }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] };
        },
      }),
      onEvent: tracer.onEvent,
    });
    await generateHarness({ harness, session: "sess_shell", prompt: "Write hi." });
    await db.flush();

    const trace = fake.traces.get(tracer.traceIdFor("sess_shell")!);
    expect(trace?.compute).toEqual({ tier: "tier-0", provider: "just-bash", activeMs: expect.any(Number) });
    // The row with the usage went out before the turn's spans closed it.
    expect(fake.spansOf(trace!.id).find((span) => span.id === "turn")?.status).toBe("ok");
  });
});

it("adds only MCP identity and account mode to started and terminal tool spans", async () => {
  const fake = fakeLittleDB();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
  const tracer = db.harnessTracer({ harness: "mcp-fixture", captureContent: false });
  const event = { sessionId: "mcp-session", turnId: "mcp-turn", timestamp: "2026-11-19T00:00:00.000Z" };
  await tracer.onEvent({ ...event, type: "harness.session.started" });
  const syntheticOnly = { ignored: "synthetic-trace-marker" };
  for (const [i, auth] of (["none", "agent", "user"] as const).entries()) {
    const metadata = { toolName: "mcp_call_tool", toolCallId: `mcp-${i}`, mcp: { server: "tasks", tool: `original_${i}`, auth, ...syntheticOnly } };
    // An exporter that joins partway through a turn may receive only the terminal event.
    if (i !== 2) await tracer.onEvent({ ...event, type: "harness.tool_call.started", metadata });
    await tracer.onEvent({ ...event, type: i === 2 ? "harness.tool_call.failed" : "harness.tool_call.succeeded", metadata: i === 1 ? { toolName: metadata.toolName, toolCallId: metadata.toolCallId } : metadata });
  }
  await tracer.onEvent({ ...event, type: "harness.session.completed" });
  await db.flush();
  const spans = fake.spansOf(tracer.traceIdFor(event.sessionId)!).filter(span => span.type === "tool");
  expect(spans).toHaveLength(3);
  for (const [i, auth] of (["none", "agent", "user"] as const).entries()) {
    const attributes = spans.find(span => span.attributes?.toolCallId === `mcp-${i}`)?.attributes ?? {};
    expect(Object.fromEntries(Object.entries(attributes).filter(([key]) => key.startsWith("mcp")))).toEqual({ "mcp.server": "tasks", "mcp.tool": `original_${i}`, "mcp.auth": auth });
  }
  expect(JSON.stringify(spans)).not.toContain(syntheticOnly.ignored);
});
