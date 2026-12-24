import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { APICallError, tool, type LanguageModel } from "ai";
import { MockLanguageModelV3, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { recordKey } from "../local-host/durable-store.js";
import { join } from "node:path";
import { sha256Digest } from "../events/durability.js";
import { createHarness } from "../create-harness.js";
import { harnessToolContext } from "../connectors/tool-context.js";
import { answerInputRequest, listInputRequests } from "../human-input/answers.js";
import { localHost, createInMemoryDurableStore, createInMemoryOrchestrationServices } from "../local-host/index.js";
import { withTempDir } from "../test/temp.js";
import { generateHarness } from "./generate-harness.js";
import { streamHarness } from "./stream-harness.js";
import { HarnessTurnLimitError } from "./turn-limits.js";
import { virtualHost } from "../virtual-host/virtual-host.js";
import { resumeParked } from "./resume-parked.js";
import type { Harness } from "../types.js";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
function scripted(parks = 2) {
  let calls = 0;
  const requests: Parameters<MockLanguageModelV3["doGenerate"]>[0][] = [];
  const next = (request: typeof requests[number]) => {
    calls++;
    requests.push(request);
    return calls <= parks && request.toolChoice?.type !== "none"
      ? { content: [{ type: "tool-call" as const, toolCallId: `call_${calls}`, toolName: "approve", input: JSON.stringify({ key: `card_${calls}` }) }], finishReason: { unified: "tool-calls" as const, raw: "tool-calls" } }
      : { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" } };
  };
  const model = new MockLanguageModelV3({
    provider: "test", modelId: "priced",
    doGenerate: async request => ({ ...next(request), usage, warnings: [] }),
    doStream: async request => {
      const response = next(request);
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        for (const part of response.content) if (part.type === "text") {
          controller.enqueue({ type: "text-start", id: "text" }); controller.enqueue({ type: "text-delta", id: "text", delta: part.text }); controller.enqueue({ type: "text-end", id: "text" });
        } else controller.enqueue(part);
        controller.enqueue({ type: "finish", finishReason: response.finishReason, usage }); controller.close();
      } }) };
    },
  });
  return { model, requests, calls: () => calls };
}
const approve = tool({ description: "Ask for approval.", inputSchema: z.object({ key: z.string() }), execute: async ({ key }, options) => {
  const result = await harnessToolContext(options).ask!({ question: key, options: [{ id: "yes", label: "Yes" }] }, { key, wait: true });
  return result.status === "parked" ? result.output : "approved";
} });
async function answer(harness: Harness) {
  const request = (await listInputRequests({ harness, sessionId: "s" }))[0];
  expect(request).toBeDefined();
  await answerInputRequest({ harness, sessionId: "s", requestId: request!.requestId, answer: { option: "yes" } });
}

describe("logical turn model budgets", () => {
  it.each(["generate", "stream"] as const)("persists one budget through two parks and fresh hosts (%s)", async mode => {
    await withTempDir(async dir => {
      const model = scripted();
      const create = () => createHarness({ host: localHost({ dataDir: dir, sandbox: "in-process" }), model: model.model, tools: { approve }, humanInput: { tool: false }, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: () => .1 } });
      let harness = create();
      if (mode === "generate") expect((await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).status).toBe("parked");
      else expect((await streamHarness({ harness, session: "s", runId: "root", prompt: "Go" }).finished).status).toBe("parked");
      harness = create(); await answer(harness);
      expect((await resumeParked({ harness })).resumed[0]!.result.status).toBe("parked");
      harness = create(); await answer(harness);
      expect((await resumeParked({ harness })).resumed[0]!.result).toMatchObject({ status: "completed", text: "done", stopReason: "step-limit" });
      expect(model.calls()).toBe(3);
      expect(model.requests.map(request => request.toolChoice?.type)).toEqual(["auto", "auto", "none"]);
      expect(JSON.stringify(model.requests[2]?.prompt)).toContain("Write a closing reply");
      const state = await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" });
      expect(state.steps).toBe(3); expect(state.costUsd).toBeCloseTo(.3);
    });
  });
  it.each(["generate", "stream"] as const)("still refuses after a retry exhausts the final attempt (%s)", async mode => {
    const requestChoices: Array<string | undefined> = [];
    const decline = async (request: Parameters<MockLanguageModelV3["doGenerate"]>[0]) => {
      requestChoices.push(request.toolChoice?.type);
      throw new APICallError({
        message: "Synthetic retryable refusal", url: "https://example.invalid",
        requestBodyValues: {}, statusCode: 429, responseHeaders: { "retry-after-ms": "1" },
      });
    };
    const model = new MockLanguageModelV3({ doGenerate: decline, doStream: decline });
    const host = virtualHost();
    const harness = createHarness({ host, model, runtime: { bash: false }, turnLimits: {
      accounting: "logical-turn", maxSteps: 2, refusedBeforeEffect: () => true,
    } });
    const options = { harness, session: "s", runId: "root", prompt: "Go", maxRetries: 2 };
    await expect(mode === "generate" ? generateHarness(options) : streamHarness(options).finished)
      .rejects.toMatchObject({ reason: "StepLimitExceeded" });
    expect(requestChoices).toEqual(["auto", "auto"]);
    const state = await host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" });
    expect(state).toMatchObject({ steps: 2, receipts: [{ state: "refused" }, { state: "refused" }] });
  });

  it.each(["generate", "stream"] as const)("refuses the closing attempt when the priced ledger has an unsettled hold (%s)", async mode => {
    const worker = scripted(0);
    const host = virtualHost();
    const ledger = host.durable!.turnBudgets!;
    const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
    await ledger.open(ref, { maxSteps: 2, maxCostUsd: 1 }, { create: true });
    await ledger.reserve(ref, { runId: "root", model: "test/priced" });
    const harness = createHarness({ host, model: worker.model, runtime: { bash: false }, turnLimits: {
      accounting: "logical-turn", maxSteps: 2, maxCostUsd: 1, price: () => .1,
    } });
    const options = { harness, session: "s", runId: "root", prompt: "Go" };
    await expect(mode === "generate" ? generateHarness(options) : streamHarness(options).finished)
      .rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(worker.calls()).toBe(0);
    expect(await ledger.inspect(ref)).toMatchObject({ steps: 1, receipts: [{ state: "reserved" }] });
  });

  it("keeps a one-attempt turn's tool behavior", async () => {
    const worker = scripted();
    const harness = createHarness({ host: virtualHost(), model: worker.model, tools: { approve },
      humanInput: { tool: false }, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 1 } });
    expect((await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).status).toBe("parked");
    await answer(harness);
    const result = await resumeParked({ harness, maxAttempts: 1 });
    expect(result.failed[0]!.error).toMatchObject({ reason: "StepLimitExceeded" });
    expect(worker.requests.map(request => request.toolChoice?.type)).toEqual(["auto"]);
  });

  it.each(["generate", "stream"] as const)("replays a first-step closing reply from an exhausted logical turn (%s)", async mode => {
    const worker = scripted(0);
    const host = virtualHost();
    const ledger = host.durable!.turnBudgets!;
    const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
    await ledger.open(ref, { maxSteps: 2, maxCostUsd: null }, { create: true });
    const occurrenceId = await ledger.reserve(ref, { runId: "earlier", model: "test/priced" });
    await ledger.refuse!(ref, { occurrenceId });
    const harness = createHarness({ host, model: worker.model, sessionLog: inMemorySessionLog(), runtime: { bash: false },
      turnLimits: { accounting: "logical-turn", maxSteps: 2 } });
    const options = { harness, session: "s", runId: "root", prompt: "Go" };
    const run = () => mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
    await expect(run()).resolves.toMatchObject({ status: "completed", stopReason: "step-limit" });
    await expect(run()).resolves.toMatchObject({ status: "completed", stopReason: "step-limit" });
    expect(worker.requests.map(request => request.toolChoice?.type)).toEqual(["none"]);
    expect(await ledger.inspect(ref)).toMatchObject({ steps: 2 });
  });
  it("keeps an ack-lost reservation held without reporting paid usage", async () => {
    await withTempDir(async dir => {
      const store = createInMemoryDurableStore();
      const write = store.writeJsonDurable!.bind(store);
      let fail = true;
      store.writeJsonDurable = async (path, value) => {
        await write(path, value);
        if (fail && (value as { steps: number }).steps === 1) { fail = false; throw new Error("lost reserve acknowledgement"); }
      };
      const services = createInMemoryOrchestrationServices({ store });
      const model = scripted(0);
      const harness = createHarness({ host: localHost({ dataDir: dir, orchestration: services, sandbox: "in-process" }), model: model.model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: () => .1 } });
      await expect(generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
      await expect(generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
      expect(model.calls()).toBe(0);
      const state = await services.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" });
      expect(state.costUsd).toBe(0); expect(state.receipts[0]!.state).toBe("reserved");
    });
  });
});


it.each(["steps", "cost"] as const)("keeps cumulative %s through two parks in three actual processes", async cap => {
  await withTempDir(async directory => {
    const child = async (stage: string) => {
      const result = await promisify(execFile)(process.execPath, ["--no-warnings", "--experimental-transform-types", fileURLToPath(new URL("../test/fixtures/logical-budget-process.mjs", import.meta.url)), directory, stage, cap], { env: {} });
      return JSON.parse(result.stdout.trim());
    };
    expect(await child("start")).toEqual({ status: "parked", calls: 1 });
    if (cap === "steps") {
      expect(await child("resume")).toEqual({ status: "completed", reason: "step-limit", calls: 1 });
      expect(await child("after-limit")).toEqual({ status: "failed", reason: "StepLimitExceeded", calls: 0 });
    } else {
      expect(await child("resume")).toEqual({ status: "parked", calls: 1 });
      expect(await child("resume")).toEqual({ status: "failed", reason: "CostLimitExceeded", calls: 0 });
    }
  });
});


it.each(["generate", "stream"] as const)("meters prepareStep model replacement (%s)", async mode => {
  await withTempDir(async dir => {
    const original = scripted(0); const replacement = scripted(0);
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: original.model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 1, price: () => .25 } });
    const options = { harness, session: "s", runId: "root", prompt: "Go", prepareStep: () => ({ model: replacement.model }) };
    if (mode === "generate") await generateHarness(options); else await streamHarness(options).finished;
    expect(original.calls()).toBe(0); expect(replacement.calls()).toBe(1);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: .25 });
  });
});

it("replays a persisted completed response without another paid call or debit", async () => {
  await withTempDir(async dir => {
    const log = inMemorySessionLog(); const model = scripted(0);
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: model.model, sessionLog: log, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 1, maxCostUsd: 3, price: () => .5 } });
    const options = { harness, session: "s", runId: "root", prompt: "Go" };
    await generateHarness(options); await generateHarness(options);
    expect(model.calls()).toBe(1);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: .5 });
  });
});

it("a required model.called append failure cannot reach the provider", async () => {
  await withTempDir(async dir => {
    const log = inMemorySessionLog(); const model = scripted(0);
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: model.model, sessionLog: { priorEvents: log.priorEvents, append: async event => { if (event.type === "harness.model.called") throw new Error("model start acknowledgement failed"); return log.append(event); } }, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 2 } });
    await expect(generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).rejects.toThrow();
    expect(model.calls()).toBe(0);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 0, costUsd: 0 });
  });
});

it.each(["missing", "malformed", "mode", "caps"] as const)("refuses %s accounting on a continuation before provider I/O", async fault => {
  await withTempDir(async dir => {
    const model = scripted();
    const services = createInMemoryOrchestrationServices();
    const base = { host: localHost({ dataDir: dir, orchestration: services }), model: model.model, tools: { approve }, humanInput: { tool: false as const }, runtime: { bash: false as const } };
    const harness = createHarness({ ...base, turnLimits: { accounting: "logical-turn", maxSteps: 3 } });
    await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" }); await answer(harness);
    const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
    if (fault === "missing" || fault === "malformed") {
      // The journal survives the specific budget-record loss/corruption.
      const store = createInMemoryDurableStore();
      const legacyServices = createInMemoryOrchestrationServices({ store });
      const state = await services.turnBudgets!.inspect(ref);
      await legacyServices.turnBudgets!.open(ref, state.caps, { create: true });
      const path = join("/in-memory", "turn-budgets", `${recordKey(ref)}.json`);
      if (fault === "missing") await store.remove(path); else await store.writeJson(path, { bad: "state" });
      const failed = createHarness({ ...base, host: localHost({ dataDir: dir, orchestration: { ...services, turnBudgets: legacyServices.turnBudgets! } }), turnLimits: { accounting: "logical-turn", maxSteps: 3 } });
      const result = await resumeParked({ harness: failed, maxAttempts: 1 });
      expect(result.failed[0]!.error).toMatchObject({ reason: "BudgetStateUnavailable" });
    } else {
      const changed = createHarness({ ...base, turnLimits: fault === "mode" ? { accounting: "run", maxSteps: 3 } : { accounting: "logical-turn", maxSteps: 4 } });
      const result = await resumeParked({ harness: changed, maxAttempts: 1 });
      expect(result.failed[0]!.error).toMatchObject({ reason: "BudgetStateUnavailable" });
    }
    expect(model.calls()).toBe(1);
  });
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

it.each([
  { retry: "generate", outcome: "settled" },
  { retry: "stream", outcome: "settled" },
  { retry: "stream", outcome: "cap reached" },
  { retry: "generate", outcome: "write failed" },
  { retry: "generate", outcome: "authority revoked" },
  { retry: "stream", outcome: "retry cancelled" },
])("waits for priced usage after stream cancellation before a $retry retry ($outcome)", async ({ retry, outcome }) => {
  const host = virtualHost();
  const ledger = host.durable!.turnBudgets!;
  const reserve = vi.spyOn(ledger, "reserve");
  const settle = ledger.settle.bind(ledger);
  const writing = latch();
  const release = latch();
  const written = latch();
  vi.spyOn(ledger, "settle").mockImplementationOnce(async (ref, receipt) => {
    writing.resolve();
    try {
      await release.promise;
      if (outcome === "write failed") throw new HarnessTurnLimitError("BudgetStateUnavailable", "Synthetic write failure");
      await settle(ref, receipt);
    } finally {
      written.resolve();
    }
  });
  const model = scripted(0);
  const harness = createHarness({
    host, model: model.model, runtime: { bash: false },
    turnLimits: { accounting: "logical-turn", maxCostUsd: outcome === "cap reached" ? .25 : 1, price: () => .25 },
  });
  const options = { harness, session: "s", runId: "root", prompt: "Go", maxRetries: 0 };
  const first = new AbortController();
  const stream = streamHarness({ ...options, abortSignal: first.signal });
  await writing.promise;
  first.abort();
  await expect(stream.finished).rejects.toThrow();

  // The cancelled caller is gone, but a priced finish is still being committed.
  const next = new AbortController();
  const entered = latch();
  let revoked = false;
  const again = { ...options, abortSignal: next.signal, beforeInvocation: () => {
    if (revoked) throw new Error("Synthetic revocation");
    entered.resolve();
  } };
  const result = retry === "stream" ? streamHarness(again).finished : generateHarness(again);
  void result.catch(() => {});
  try {
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(model.calls()).toBe(1);
    revoked = outcome === "authority revoked";
    if (outcome === "retry cancelled") {
      next.abort();
      await expect(result).rejects.toThrow();
    }
  } finally {
    release.resolve();
    await written.promise;
  }
  if (outcome === "settled") expect((await result).status).toBe("completed");
  if (outcome === "cap reached") await expect(result).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  if (outcome === "write failed") await expect(result).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  if (revoked) await expect(result).rejects.toThrow("Synthetic revocation");
  const state = await ledger.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" });
  expect(state.receipts.map(receipt => receipt.state)).toEqual(
    outcome === "settled" ? ["settled", "settled"] : [outcome === "write failed" ? "reserved" : "settled"]);
  expect(state.costUsd).toBe(outcome === "settled" ? .5 : outcome === "write failed" ? 0 : .25);
  expect(model.calls()).toBe(outcome === "settled" ? 2 : 1);
});

it("charges delayed usage once and rejects a conflicting receipt without granting an extra step", async () => {
  const services = createInMemoryOrchestrationServices();
  const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
  await services.turnBudgets!.open(ref, { maxSteps: 3, maxCostUsd: 3 }, { create: true });
  const occurrenceId = await services.turnBudgets!.reserve(ref, { runId: "run", model: "test/priced" });
  await expect(services.turnBudgets!.reserve(ref, { runId: "retry", model: "test/priced" }))
    .rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  const normalized = { inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, outputTokenDetails: { textTokens: 1, reasoningTokens: 0 } };
  const response = { occurrenceId, usage: normalized, pricedModel: "priced", costUsd: .5, responseDigest: sha256Digest({ known: true }) };
  await services.turnBudgets!.settle(ref, response); await services.turnBudgets!.settle(ref, response);
  expect(await services.turnBudgets!.inspect(ref)).toMatchObject({ steps: 1, costUsd: .5 });
  await expect(services.turnBudgets!.settle(ref, { ...response, costUsd: 0 })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  expect(await services.turnBudgets!.reserve(ref, { runId: "retry", model: "test/priced" })).toBe("root:model:2");
  expect(await services.turnBudgets!.inspect(ref)).toMatchObject({ steps: 2, costUsd: .5 });
});

it.each(["reserved", "uncertain", "settled"] as const)("includes a %s checker exactly once in the next micro-dollar hold after restart", async state => {
  const store = createInMemoryDurableStore();
  const ledger = createInMemoryOrchestrationServices({ store }).turnBudgets!;
  const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
  const caps = { maxSteps: 3, maxCostUsd: 1 };
  await ledger.open(ref, caps, { create: true });
  const model = { runId: "root", model: "test/worker", upperMicros: 500_000 };
  const occurrenceId = await ledger.reserve(ref, model);
  const receipt = { responseDigest: sha256Digest("synthetic"), usage: {
    inputTokens: 1, outputTokens: 1, totalTokens: 2,
    inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
  } };
  await ledger.settle(ref, { ...receipt, occurrenceId, pricedModel: "worker", debitMicros: 500_000, costUsd: 0.5 });
  const check = { kind: "check", runId: "checker", index: 0, upperUsd: 0.25, callUsd: null } as const;
  await ledger.agents!.reserve(ref, check);
  if (state === "uncertain") await ledger.agents!.close(ref, check, "uncertain");
  if (state === "settled") await ledger.agents!.close(ref, check, { ...receipt, costUsd: 0.2500001 });
  const cold = createInMemoryOrchestrationServices({ store }).turnBudgets!;
  await cold.open(ref, caps, { create: false });
  const remaining = state === "settled" ? 249_999 : 250_000;
  expect(await cold.inspect(ref)).toMatchObject({ steps: 1, agentAttempts: [{ state, kind: "check" }] });
  await expect(cold.agents!.reserve(ref, { ...check, index: 1, upperUsd: 0.01 })).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  await expect(cold.reserve(ref, { ...model, upperMicros: remaining + 1 })).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  await expect(cold.reserve(ref, { ...model, upperMicros: remaining })).resolves.toBe("root:model:2");
});

it("subtracts live child holds before halving the remainder and still blocks uncertain child spend", async () => {
  const ledger = createInMemoryOrchestrationServices().turnBudgets!;
  const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
  await ledger.open(ref, { maxSteps: 3, maxCostUsd: 1 }, { create: true });
  const child = { runId: "child", index: 0, upperUsd: 0.5, callUsd: null };
  const check = { ...child, kind: "check", runId: "checker", upperUsd: 0.25 } as const;
  await ledger.agents!.reserve(ref, child);
  await expect(ledger.agents!.reserve(ref, { ...check, upperUsd: 0.250001 })).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  await ledger.agents!.reserve(ref, check);
  expect(await ledger.agents!.available(ref)).toBe(0.25);
  await ledger.agents!.close(ref, check, "uncertain");
  await ledger.agents!.close(ref, child, "uncertain");
  await expect(ledger.reserve(ref, { runId: "root", model: "test/worker" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  expect(await ledger.inspect(ref)).toMatchObject({ steps: 0, costUsd: 0.25 });
});

it("counts live child bounds against the cap but never treats uncertain spend as a safe bound", async () => {
  const ledger = createInMemoryOrchestrationServices().turnBudgets!;
  const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
  await ledger.open(ref, { maxSteps: 3, maxCostUsd: 1 }, { create: true });
  const agents = ledger.agents!;
  const first = { runId: "first", index: 0, upperUsd: .75, callUsd: null };
  const next = { ...first, runId: "next", upperUsd: .25 };
  await agents.reserve(ref, first);
  expect(await agents.available(ref)).toBe(.25);
  await expect(agents.reserve(ref, { ...next, upperUsd: .26 })).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  await agents.reserve(ref, next);
  expect(await agents.available(ref)).toBe(0);
  await agents.close(ref, next, "refused");
  await agents.close(ref, first, "uncertain");
  // The same state can also mean that actual pricing exceeded the supplied bound.
  await expect(agents.reserve(ref, { ...next, runId: "retry" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  await expect(ledger.reserve(ref, { runId: "root", model: "test/priced" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  expect(await ledger.inspect(ref)).toMatchObject({
    steps: 0, costUsd: 0, agentAttempts: [{ state: "uncertain", upperUsd: .75 }, { state: "refused" }],
  });
});

it("counts what a restart cut off up to its bound, once, and leaves attempts without a bound unresolved", async () => {
  const store = createInMemoryDurableStore();
  const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
  const caps = { maxSteps: 5, maxCostUsd: 1 };
  const before = createInMemoryOrchestrationServices({ store }).turnBudgets!;
  await before.open(ref, caps, { create: true });
  await before.agents!.reserve(ref, { runId: "child", index: 0, upperUsd: 0.25, callUsd: null });
  // A sub-agent that this very process still runs settles its own hold.
  await before.settleInterrupted!(ref);
  expect(await before.inspect(ref)).toMatchObject({ costUsd: 0, agentAttempts: [{ state: "reserved" }] });

  const after = createInMemoryOrchestrationServices({ store }).turnBudgets!;
  await expect(after.agents!.available(ref)).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  await after.settleInterrupted!(ref);
  expect(await after.inspect(ref)).toMatchObject({ costUsd: 0.25, agentAttempts: [{ state: "settled", costUsd: 0.25 }] });
  const model = { runId: "root", model: "test/worker", upperMicros: 300_000 };
  await after.reserve(ref, model);
  await after.settleInterrupted!(ref);
  await after.settleInterrupted!(ref);
  expect(await after.inspect(ref)).toMatchObject({ steps: 1, costUsd: 0.55, receipts: [{ state: "settled", estimated: true }] });
  await expect(after.reserve(ref, { ...model, upperMicros: 450_001 })).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  await expect(after.reserve(ref, { ...model, upperMicros: 450_000 })).resolves.toBe("root:model:2");

  const unbounded = { ...ref, originRunId: "unbounded" };
  await after.open(unbounded, caps, { create: true });
  await after.reserve(unbounded, { runId: "unbounded", model: "test/worker" });
  await after.settleInterrupted!(unbounded);
  await expect(after.reserve(unbounded, { runId: "unbounded", model: "test/worker" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
});


it.each(["generate", "stream"] as const)("awaits the trusted provider guard and refuses aliases (%s)", async mode => {
  await withTempDir(async dir => {
    const model = scripted(0);
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: model.model, runtime: { bash: false } });
    let checked = 0;
    const options = { harness, session: "s", prompt: "Go", beforeInvocation: async () => { await Promise.resolve(); checked++; throw new Error("dispatch cancelled"); } };
    const run = () => mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
    await expect(run()).rejects.toThrow("dispatch cancelled");
    expect(checked).toBeGreaterThan(0); expect(model.calls()).toBe(0);
    const alias = { ...options, model: "test/alias" as const, beforeInvocation: async () => {} };
    await expect(mode === "generate" ? generateHarness(alias) : streamHarness(alias).finished).rejects.toMatchObject({ name: "HarnessInputError" });
    expect(model.calls()).toBe(0);
  });
});

it.each(["generate", "stream"] as const)("denies unknown usage without refunding its reservation (%s)", async mode => {
  await withTempDir(async dir => {
    let calls = 0;
    const invalid = { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV3({ doGenerate: async () => { calls++; return { content: [{ type: "text", text: "unconfirmed" }], usage: invalid, warnings: [], finishReason: { unified: "stop", raw: "stop" } }; }, doStream: async () => { calls++; return { stream: new ReadableStream({ start(c) { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: invalid }); c.close(); } }) }; } });
    const harness = createHarness({ host: localHost({ dataDir: dir }), model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: () => .1 } });
    const run = () => mode === "generate" ? generateHarness({ harness, session: "s", runId: "root", prompt: "Go" }) : streamHarness({ harness, session: "s", runId: "root", prompt: "Go" }).finished;
    await expect(run()).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    await expect(run()).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(calls).toBe(1);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: 0, receipts: [{ state: "reserved" }] });
  });
});

it.each([NaN, -1, Infinity, "throws"] as const)("fails closed when response pricing is %s", async invalid => {
  await withTempDir(async dir => {
    const model = scripted(0);
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: model.model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: () => { if (invalid === "throws") throw new Error("unknown price"); return invalid; } } });
    await expect(generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(model.calls()).toBe(1);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: 0, receipts: [{ state: "reserved" }] });
  });
});

it("legacy five-method stores remain usable per run but refuse logical accounting", async () => {
  await withTempDir(async dir => {
    const store = createInMemoryDurableStore(); delete store.writeJsonDurable;
    const model = scripted(0); const host = localHost({ dataDir: dir, orchestration: createInMemoryOrchestrationServices({ store }) });
    const legacy = createHarness({ host, model: model.model, runtime: { bash: false }, turnLimits: { accounting: "run", maxSteps: 2 } });
    await generateHarness({ harness: legacy, session: "legacy", prompt: "Go" });
    const logical = createHarness({ host, model: model.model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 2 } });
    await expect(generateHarness({ harness: logical, session: "s", prompt: "Go" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(model.calls()).toBe(1);
  });
});

it.each(["before-settle", "after-settle", "after-response"] as const)("preserves accounting across real process exit %s", async stage => {
  await withTempDir(async directory => {
    const child = async (step: string) => JSON.parse((await promisify(execFile)(process.execPath, ["--no-warnings", "--experimental-transform-types", fileURLToPath(new URL("../test/fixtures/logical-budget-crash.mjs", import.meta.url)), directory, step], { env: {} })).stdout.trim());
    expect(await child(stage)).toEqual({ interrupted: stage, calls: 1 });
    expect(await child("retry")).toEqual(stage === "before-settle"
      ? { reason: "BudgetStateUnavailable", calls: 0, steps: 1, costUsd: 0 }
      : stage === "after-settle" ? { status: "completed", calls: 1, steps: 2, costUsd: 1 }
      : { status: "completed", calls: 0, steps: 1, costUsd: .5 });
  });
});

it("legacy parked snapshots cannot acquire a fresh logical allowance", async () => {
  await withTempDir(async dir => {
    const model = scripted(); const host = localHost({ dataDir: dir });
    const config = { host, model: model.model, tools: { approve }, humanInput: { tool: false as const }, runtime: { bash: false as const } };
    await generateHarness({ harness: createHarness(config), session: "s", runId: "legacy", prompt: "Go" });
    const harness = createHarness({ ...config, turnLimits: { accounting: "logical-turn", maxSteps: 3 } });
    await answer(harness);
    expect((await resumeParked({ harness, maxAttempts: 1 })).failed[0]!.error).toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(model.calls()).toBe(1);
  });
});

it.each(["before", "after"] as const)("interrupted resume %s response settlement never resets allowance", async fault => {
  await withTempDir(async dir => {
    const store = createInMemoryDurableStore(); const write = store.writeJsonDurable!.bind(store);
    const services = createInMemoryOrchestrationServices({ store }); const model = scripted(1); let enabled = false;
    store.writeJsonDurable = async (path, value) => {
      const state = value as { receipts?: { state: string }[] };
      const interrupt = enabled && state.receipts?.length === 2 && state.receipts[1]!.state === "settled";
      if (interrupt && fault === "before") { enabled = false; throw new Error("interrupted resumed settlement"); }
      await write(path, value);
      if (interrupt && fault === "after") { enabled = false; throw new Error("interrupted resumed acknowledgement"); }
    };
    const create = () => createHarness({ host: localHost({ dataDir: dir, orchestration: services }), model: model.model, tools: { approve }, humanInput: { tool: false }, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: () => .5 } });
    let harness = create();
    await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" }); await answer(harness); enabled = true;
    expect((await resumeParked({ harness, retryDelayMs: 0 })).failed[0]!.willRetry).toBe(true);
    harness = create();
    const retry = await resumeParked({ harness, maxAttempts: 1 });
    if (fault === "before") expect(retry.failed[0]!.error).toMatchObject({ reason: "BudgetStateUnavailable" });
    else expect(retry.resumed[0]!.result.status).toBe("completed");
    expect(model.calls()).toBe(fault === "before" ? 2 : 3);
    expect(await services.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: fault === "before" ? 2 : 3, costUsd: fault === "before" ? .5 : 1.5 });
  });
});

it("surviving model-request proof prevents recreation when both accounting files are missing", async () => {
  await withTempDir(async dir => {
    const store = createInMemoryDurableStore(); const services = createInMemoryOrchestrationServices({ store }); const model = scripted(0); const log = inMemorySessionLog();
    const harness = createHarness({ host: localHost({ dataDir: dir, orchestration: services }), model: model.model, sessionLog: log, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 2 } });
    await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" });
    const ref = { version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" } as const;
    for (const name of ["turn-budgets", "turn-budget-origins"]) await store.remove(join("/in-memory", name, `${recordKey(ref)}.json`));
    await expect(generateHarness({ harness, session: "s", runId: "root", prompt: "Go" })).rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(model.calls()).toBe(1);
  });
});


it.each(["v2", "v4"] as const)("accounts accepted %s provider interfaces in generate and stream", async version => {
  for (const mode of ["generate", "stream"] as const) await withTempDir(async dir => {
    const model: LanguageModel = version === "v4" ? new MockLanguageModelV4({ modelId: "priced", doGenerate: { content: [{ type: "text", text: "done" }], usage, finishReason: { unified: "stop", raw: "stop" }, warnings: [] }, doStream: { stream: new ReadableStream({ start(c) { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } }); c.close(); } }) } }) : {
      specificationVersion: "v2", provider: "test", modelId: "priced", supportedUrls: {},
      doGenerate: async () => ({ content: [{ type: "text", text: "done" }], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: "stop", warnings: [] }),
      doStream: async () => ({ stream: new ReadableStream({ start(c) { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "finish", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: "stop" }); c.close(); } }) }),
    };
    const harness = createHarness({ host: localHost({ dataDir: dir }), model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 2, price: () => .5 } });
    const options = { harness, session: "s", runId: "root", prompt: "Go" };
    if (mode === "generate") await generateHarness(options); else await streamHarness(options).finished;
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: .5, receipts: [{ state: "settled" }] });
  });
});

it("a missing reference with a surviving logical marker cannot downgrade to per-run", async () => {
  await withTempDir(async dir => {
    const model = scripted(); const services = createInMemoryOrchestrationServices();
    const host = localHost({ dataDir: dir, orchestration: services });
    const config = { host, model: model.model, tools: { approve }, humanInput: { tool: false as const }, runtime: { bash: false as const } };
    const harness = createHarness({ ...config, turnLimits: { accounting: "logical-turn", maxSteps: 3 } });
    await generateHarness({ harness, session: "s", runId: "root", prompt: "Go" }); await answer(harness);
    const read = services.results.getByIdempotencyKey.bind(services.results);
    services.results.getByIdempotencyKey = async input => {
      const saved = await read(input); if (!saved) return saved;
      const value = saved.value as { budgetRef?: unknown; budgetAccounting?: unknown };
      if (value?.budgetAccounting === "logical-turn") { const { budgetRef: _lost, ...damaged } = value; return { ...saved, value: damaged }; }
      return saved;
    };
    const downgraded = createHarness({ ...config, turnLimits: { accounting: "run", maxSteps: 3 } });
    expect((await resumeParked({ harness: downgraded, maxAttempts: 1 })).failed[0]!.error).toMatchObject({ reason: "BudgetStateUnavailable" });
    expect(model.calls()).toBe(1);
  });
});


it.each(["generate", "stream"] as const)("prices the response model identity returned by a router (%s)", async mode => {
  await withTempDir(async dir => {
    const priced: string[] = [];
    const model = new MockLanguageModelV3({ modelId: "cheap-router", doGenerate: { content: [{ type: "text", text: "done" }], usage, warnings: [], finishReason: { unified: "stop", raw: "stop" }, response: { modelId: "actual-expensive" } }, doStream: { stream: new ReadableStream({ start(c) { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "response-metadata", modelId: "actual-expensive" }); c.enqueue({ type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } }); c.close(); } }) } });
    const harness = createHarness({ host: localHost({ dataDir: dir }), model, runtime: { bash: false }, turnLimits: { accounting: "logical-turn", maxSteps: 3, maxCostUsd: 3, price: ({ model }) => { priced.push(model); return model === "actual-expensive" ? 3.5 : .01; } } });
    const options = { harness, session: "s", runId: "root", prompt: "Go" };
    if (mode === "generate") await generateHarness(options); else await streamHarness(options).finished;
    expect(priced).toEqual(["actual-expensive"]);
    expect(await harness.config.host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "s", originRunId: "root" })).toMatchObject({ steps: 1, costUsd: 3.5, receipts: [{ pricedModel: "actual-expensive" }] });
    await expect(generateHarness(options)).rejects.toMatchObject({ reason: "CostLimitExceeded" });
  });
});
