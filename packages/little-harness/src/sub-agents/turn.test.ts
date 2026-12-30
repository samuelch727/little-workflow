import { generateText, streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  asTool, createHarness, defineAgent, generateHarness, HarnessParamsRefreshUnavailableError, HarnessTurnLimitError, harnessToolContext, localHost, streamHarness, virtualHost,
  type AgentRunResult, type CreateHarnessOptions, type HarnessEvent, type HarnessParamsSupplier,
} from "../index.js";
import { logicalTurnBudget } from "../execution/logical-turn-budget.js";
import { inMemorySessionLog } from "../remote-session/index.js";
import { remoteTool, remoteTools } from "../remote-tools/index.js";
import { withTempDir } from "../test/temp.js";
import { validateTraceEvent } from "../trace/validate.js";
import type { AgentUsage, ResolvedAgentRun } from "./contract.js";
import { childModel } from "./meter.js";

const usage = {
  inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const reply = (text: string) => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [],
});
const toolCall = (toolName: string, input: unknown) => ({
  content: [{ type: "tool-call" as const, toolCallId: `call_${toolName}`, toolName, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" }, usage, warnings: [],
});

function parent(name = "pipeline", input: unknown = {}) {
  let calls = 0;
  return scriptedParent(() => calls++ === 0 ? toolCall(name, input) : reply("Done."));
}

function scriptedParent(next: () => ReturnType<typeof toolCall> | ReturnType<typeof reply>) {
  return new MockLanguageModelV3({
    provider: "synthetic", modelId: "parent",
    doGenerate: async () => next(),
    doStream: async () => {
      const response = next();
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        for (const part of response.content) {
          if (part.type === "text") {
            controller.enqueue({ type: "text-start", id: "text" });
            controller.enqueue({ type: "text-delta", id: "text", delta: part.text });
            controller.enqueue({ type: "text-end", id: "text" });
          } else controller.enqueue(part);
        }
        controller.enqueue({ type: "finish", finishReason: response.finishReason, usage });
        controller.close();
      } }) };
    },
  });
}

it.each([["generate", "page"], ["stream", "route"]] as const)("refreshes one turn's tool snapshots through %s", async (mode, source) => {
  type ExtraBody = { userId: string; params: { sample: string } };
  const initial = { userId: "fixture-user", params: { sample: "fixture-initial-value" } };
  const latest = { sample: "fixture-refreshed-value" };
  const turnEvents: HarnessEvent[] = [];
  const sessionLog = inMemorySessionLog();
  let startRefresh!: () => void;
  let releaseRefresh!: () => void;
  const started = new Promise<void>(resolve => { startRefresh = resolve; });
  const released = new Promise<void>(resolve => { releaseRefresh = resolve; });
  const refreshParams = vi.fn(async () => { await released; return { params: latest, source }; });
  const turnOptions = vi.fn(() => ({}));
  const contexts = new Map<string, unknown>();
  const snapshots = { first: undefined as unknown, second: undefined as unknown, result: undefined as unknown };
  const lookup = defineAgent("lookup", { instructions: "Read one label.", model: "fast", tools: ["note"] });
  const worker = parent("note");
  const note = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    contexts.set("child", harnessToolContext<ExtraBody>(options).extraBody);
    return "Blue";
  } });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const ctx = harnessToolContext<ExtraBody>(options);
    contexts.set("before", ctx.extraBody);
    const refreshing = ctx.refreshParams();
    snapshots.first = refreshing;
    startRefresh();
    snapshots.result = await refreshing;
    contexts.set("during", ctx.extraBody);
    await ctx.agents!.run({ agent: lookup, prompt: ["Labels"] });
    return "Complete";
  } });
  const parallel = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    await started;
    const refreshing = harnessToolContext(options).refreshParams();
    snapshots.second = refreshing;
    releaseRefresh();
    await refreshing;
    return "Complete";
  } });
  const later = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    contexts.set("later", harnessToolContext(options).extraBody);
    return "Complete";
  } });
  const fetch = vi.fn(async (request: Request) => {
    contexts.set("remote request", await request.json());
    return Response.json({ ok: true, output: "Blue" });
  });
  const remote = remoteTools([remoteTool({ name: "remote", description: "Read a label.", inputSchema: z.object({}) })], {
    scope: "fixture", endpoint: { fetch },
    headers: ({ harness }) => { contexts.set("remote headers", harness?.extraBody); return {}; },
    context: ({ harness }) => { contexts.set("remote context", harness?.extraBody); return undefined; },
  });
  const batch = (first: string, second: string) => ({
    ...toolCall(first, {}), content: [...toolCall(first, {}).content, ...toolCall(second, {}).content],
  });
  const replies = [batch("pipeline", "parallel"), batch("later", "remote")];
  const model = scriptedParent(() => replies.shift() ?? reply("Done."));
  const harness = createHarness({
    host: virtualHost(), model, models: { fast: worker }, subAgents: [lookup],
    tools: { pipeline, parallel, later, note, ...remote }, runtime: { bash: false }, turnOptions,
    onEvent: event => { turnEvents.push(event); }, sessionLog,
  });
  const request = { harness, session: "scope", prompt: "Read the label.", extraBody: initial, refreshParams };
  const result = mode === "stream" ? await streamHarness(request).finished : await generateHarness(request);

  expect(result.status).toBe("completed");
  const turnId = turnEvents.find(event => event.type === "harness.session.started")?.turnId;
  expect(turnId).toBeTypeOf("string");
  expect(refreshParams).toHaveBeenCalledExactlyOnceWith({ sessionId: "scope", turnId, signal: expect.any(AbortSignal) });
  expect(snapshots.first).toBe(snapshots.second);
  expect(snapshots.result).toBe(latest);
  expect(turnOptions).toHaveBeenCalledTimes(1);
  expect(contexts.get("before")).toBe(initial);
  expect(contexts.get("during")).toBe(initial);
  expect(initial.params).toEqual({ sample: "fixture-initial-value" });
  for (const name of ["later", "child", "remote headers", "remote context"]) {
    expect(contexts.get(name), name).toEqual({ userId: "fixture-user", params: latest });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(contexts.get("remote request")).not.toHaveProperty("harness");
  expect(JSON.stringify([contexts.get("remote request"), turnEvents, sessionLog.events,
    model.doGenerateCalls, model.doStreamCalls, worker.doGenerateCalls])).not.toContain("fixture-refreshed-value");
  expect(turnEvents.filter(event => event.type === "harness.params.refresh").map(event => event.metadata))
    .toEqual([{ outcome: "refreshed", source }]);
});

it.each(["missing", "failed", "mislabelled"] as const)("reports a %s refresh supplier with the public error and outcome", async (failure) => {
  const errors: unknown[] = [];
  const events: HarnessEvent[] = [];
  const probe = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    await harnessToolContext(options).refreshParams().catch(error => { errors.push(error); });
    return "Done";
  } });
  const harness = createHarness({ host: virtualHost(), model: parent("probe"), tools: { probe },
    runtime: { bash: false }, onEvent: event => { events.push(event); } });
  const supplier = vi.fn<HarnessParamsSupplier>(async () => {
    if (failure === "mislabelled") {
      return { params: { sample: "fixture-private-failure" }, source: "fixture-private-failure" as "page" };
    }
    throw new Error("fixture-private-failure");
  });
  const result = await generateHarness({ harness, prompt: "Refresh.", ...(failure === "missing" ? {} : { refreshParams: supplier }) });
  expect(result.status).toBe("completed");
  expect(supplier).toHaveBeenCalledTimes(failure === "missing" ? 0 : 1);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBeInstanceOf(HarnessParamsRefreshUnavailableError);
  expect(errors[0]).toMatchObject({ code: "params_refresh_unavailable",
    message: "The session parameters could not be refreshed. Ask the person to send a new message." });
  expect(events.filter(event => event.type === "harness.params.refresh").map(event => event.metadata))
    .toEqual([{ outcome: "unavailable" }]);
  expect(JSON.stringify(events)).not.toContain("fixture-private-failure");
});

it.each(["generate", "stream"] as const)("runs a named agent through %s with only granted tools and a causal terminal event", async mode => {
  const events: HarnessEvent[] = [];
  const seen: unknown[] = [];
  const log = inMemorySessionLog();
  const note = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    expect(harnessToolContext(options).agents).toBeUndefined();
    expect(harnessToolContext(options).invocationId).toBe(options.toolCallId);
    expect(log.events.find(event => event.occurrenceId === options.toolCallId)?.type).toBe("harness.tool_call.started");
    return "Blue";
  } });
  let calls = 0;
  const model = new MockLanguageModelV3({ provider: "synthetic", modelId: "worker", doGenerate: async request => {
    expect(request.tools?.map(entry => entry.name)).toEqual(["note", "read_tool_result"]);
    return calls++ === 0 ? toolCall("note", {}) : reply(JSON.stringify({ label: "Blue" }));
  } });
  const lookup = defineAgent("lookup", {
    instructions: "Read one label.", model: "fast", effort: "low", tools: ["note"],
    output: { mode: "object", schema: { type: "object", required: ["label"], properties: { label: { type: "string" } } } },
  });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const agents = harnessToolContext(options).agents!;
    agents.phase("lookup");
    seen.push(await agents.models(), await agents.budget(), await agents.run({ agent: lookup, prompt: ["Labels"] }));
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model }, subAgents: [lookup],
    tools: { pipeline, note }, runtime: { bash: false }, onEvent: event => { events.push(event); },
    sessionLog: log,
    turnLimits: { maxSteps: 2, price: () => 0.1 },
  });
  const request = { harness, session: "scope", prompt: "Read the label." };
  const result = mode === "stream" ? await streamHarness(request).finished : await generateHarness(request);
  expect(result.status).toBe("completed");
  expect(seen[0]).toMatchObject([{ id: "parent", roles: [] }, { id: "worker", roles: ["fast"] }]);
  expect(seen[1]).toEqual({ usdLeft: null });
  expect(seen[2]).toMatchObject({
    status: "ok", output: { label: "Blue" }, usage: { inputTokens: 4, outputTokens: 2, modelCalls: 2, toolCalls: 1, costUsd: 0.2 },
  });
  const started = events.find(event => event.type === "harness.tool_call.started");
  const completed = events.filter(event => event.type === "harness.sub_agent.completed");
  expect(completed).toHaveLength(1);
  const childToolRecords = log.events.filter(event => event.payload?.scope &&
    (event.payload?.scope as { subAgentRunId?: string }).subAgentRunId === completed[0]?.occurrenceId);
  expect(childToolRecords).toMatchObject([
    { type: "harness.tool_call.started", payload: { caller: "model", toolName: "note", args: {} } },
    { type: "harness.tool_call.succeeded", payload: { caller: "model", toolName: "note", result: "Blue" } },
  ]);
  expect(childToolRecords[1]?.occurrenceId).toBe(childToolRecords[0]?.occurrenceId);
  const childToolEvents = events.filter(event => event.occurrenceId === childToolRecords[0]?.occurrenceId);
  expect(childToolEvents).toHaveLength(2);
  expect(childToolEvents[0]?.parentEventId).toBe(started?.eventId);
  expect(childToolEvents[1]?.parentEventId).toBe(childToolEvents[0]?.eventId);
  expect(validateTraceEvent(completed[0])).toMatchObject({
    eventId: (seen[2] as AgentRunResult).trace, parentEventId: started?.eventId,
    metadata: {
      kind: "run", agent: "lookup", modelId: "worker", modelFrom: "role", modelRole: "fast",
      modelSelectedBy: "agent", phase: "lookup", effort: "low", effortFrom: "agent",
      toolsGranted: ["note", "read_tool_result"], toolsUsed: ["note"], callSite: { call: "c2", door: "developer" }, repairAttempts: 0,
    },
  });
  expect(events.find(event => event.type === "harness.session.completed")?.metadata).toMatchObject({
    subAgentUsage: { costUsd: 0.2, modelCalls: 2 },
  });
});

it("exposes only opted-in model choices and rejects the retired Agent Groups key", async () => {
  const agent = defineAgent("router", { instructions: "Return a label.", model: "fast" });
  const events: HarnessEvent[] = [];
  const defaultCall = vi.fn(async () => reply("default"));
  const override = vi.fn(async () => reply("override"));
  const model = (modelId: string, doGenerate: typeof defaultCall) => new MockLanguageModelV3({ modelId, doGenerate });
  const host = virtualHost();
  expect(() => createHarness({ host, agents: undefined } as CreateHarnessOptions)).toThrow(/renamed to agentGroups/);
  const harness = createHarness({
    host, model: parent("route", { prompt: "Pick", model: "strong" }), subAgents: [agent],
    models: { fast: model("fast-model", defaultCall), strong: model("strong-model", override) },
    tools: { route: asTool(agent, { expose: { model: ["strong"] } }) },
    runtime: { bash: false }, onEvent: event => { events.push(event); },
  });
  await generateHarness({ harness, prompt: "Route." });
  expect(defaultCall).not.toHaveBeenCalled();
  expect(override).toHaveBeenCalledTimes(1);
  expect(events.find(event => event.type === "harness.sub_agent.completed")?.metadata).toMatchObject({
    callSite: { call: "c0", door: "agent_tool" }, modelRole: "strong", modelSelectedBy: "call",
  });
});

it("checks most restrictive tool and output rules without repair and keeps parallel branch positions", async () => {
  const events: HarnessEvent[] = [];
  const results: AgentRunResult[] = [];
  const dispatch = vi.fn(async () => reply("null"));
  const gated = tool({ inputSchema: z.object({}), needsApproval: true, execute: vi.fn(async () => "sealed") });
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const agents = harnessToolContext(options).agents!;
    agents.phase("shared");
    results.push(...await agents.parallel(["first", "second"], async (label, index) => {
      if (index === 0) agents.phase("local");
      return agents.generate({ model: "fast", prompt: label, output: { mode: "json", schema: index !== 0 } });
    }));
    results.push(await agents.run({ agent: { instructions: "Read", tools: ["gated"] }, prompt: "Read", model: "fast" }));
    results.push(await agents.run({ agent: { instructions: "Read", spawns: ["another"] }, prompt: "Read", model: "fast" }));
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model }, tools: { pipeline, gated },
    runtime: { bash: false }, onEvent: event => { events.push(event); },
  });
  await generateHarness({ harness, prompt: "Summarize." });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(gated.execute).not.toHaveBeenCalled();
  expect(results).toMatchObject([
    { status: "error", reason: "invalid_output" }, { status: "ok", output: null },
    { status: "error", reason: "not_allowed", detail: "tool_denied" },
    { status: "error", reason: "not_allowed", detail: "nested_agent_denied" },
  ]);
  expect(events.filter(event => event.type === "harness.sub_agent.completed").map(event => event.metadata))
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ callSite: { call: "c0/i0/c0", door: "developer" }, phase: "local" }),
      expect.objectContaining({ callSite: { call: "c0/i1/c0", door: "developer" }, phase: "shared" }),
    ]));
});

it("admits only provably bounded attempts against shared dollars and leaves parent steps alone", async () => {
  const host = virtualHost();
  const results: AgentRunResult[] = [];
  const dispatch = vi.fn(async () => reply("yes"));
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const agents = harnessToolContext(options).agents!;
    results.push(await agents.generate({ model: "fast", prompt: "Unpriced" }));
    results.push(await agents.generate({ model: "fast", prompt: "Known", budget: { usd: 0.1 } }));
    results.push(await agents.generate({ model: "fast", prompt: "Known" }));
    return "Complete";
  } });
  const harness = createHarness({
    host, model: parent(), models: { fast: model }, tools: { pipeline }, runtime: { bash: false },
    turnLimits: {
      accounting: "logical-turn", maxSteps: 2, maxCostUsd: 1,
      subAgentMaxCostUsd: ({ request }) => JSON.stringify(request.prompt).includes("Unpriced") ? undefined : 0.25,
      price: () => 0.2,
    },
  });
  const completed = await generateHarness({ harness, runId: "budget", session: "scope", prompt: "Check tickets." });
  expect(completed.status).toBe("completed");
  expect(results).toMatchObject([
    { status: "error", reason: "unavailable", detail: "price_bound_unavailable" },
    { status: "stopped", reason: "budget" }, { status: "ok", usage: { costUsd: 0.2 } },
  ]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const state = await host.durable!.turnBudgets!.inspect({ version: "lh.turn-budget.v1", sessionId: "scope", originRunId: "budget" });
  expect(state.steps).toBe(2);
  expect(state.costUsd).toBeCloseTo(0.6);
  expect(state.agentAttempts).toMatchObject([{ state: "settled", upperUsd: 0.25, costUsd: 0.2 }]);
});

it("rechecks live authority before a model-generated tool effect and suppresses the response", async () => {
  const effects = vi.fn(async () => "not dispatched");
  const read = tool({ inputSchema: z.object({}), execute: effects });
  let authorized = true;
  let result: AgentRunResult | undefined;
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async () => {
    authorized = false;
    return toolCall("read", {});
  } });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    result = await harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    });
    authorized = true;
    return "Complete";
  } });
  const harness = createHarness({ host: virtualHost(), model: parent(), models: { fast: model }, tools: { pipeline, read }, runtime: { bash: false } });
  await generateHarness({ harness, prompt: "Check authorization.", beforeInvocation: () => {
    if (!authorized) throw new Error("private authority material");
  } });
  expect(effects).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: "error", reason: "not_allowed", detail: "authority_lost" });
  expect(JSON.stringify(result)).not.toContain("private authority material");
});

it.each(["same", "changed"] as const)("replays a parked pipeline with a %s request without more provider spend or trace events", async version => withTempDir(async dataDir => {
  const { answerInputRequest, listInputRequests, resumeParked } = await import("../index.js");
  const read = vi.fn(async () => "Blue");
  const dispatch = vi.fn(async ({ prompt }: { prompt: readonly { role: string }[] }) =>
    prompt.some(message => message.role === "tool") ? reply("Blue") : toolCall("read", {}));
  const events: HarnessEvent[] = [];
  const observations: AgentRunResult[] = [];
  let request = "Color";
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const { agents, ask } = harnessToolContext(options);
    observations.push(await agents!.run({
      agent: { instructions: "Read the label", model: "fast", tools: ["read"] }, prompt: request,
    }));
    const result = await ask!({ question: "Continue?", options: [{ id: "yes", label: "Yes" }] }, { key: "continue", wait: true });
    return result.status === "parked" ? result.output : "Complete";
  } });
  const makeHarness = (root = parent()) => createHarness({
    host: localHost({ dataDir }), model: root, models: { fast: model },
    tools: { pipeline, read: tool({ inputSchema: z.object({}), execute: read }) },
    humanInput: { tool: false }, runtime: { bash: false }, onEvent: event => { events.push(event); },
  });
  const root = parent();
  const harness = makeHarness(root);
  expect((await generateHarness({ harness, session: "replay", prompt: "Continue." })).status).toBe("parked");
  const [card] = await listInputRequests({ harness, sessionId: "replay" });
  await answerInputRequest({ harness, sessionId: "replay", requestId: card!.requestId, answer: { option: "yes" } });
  if (version === "changed") request = "Different color";
  const resumed = await resumeParked({ harness: makeHarness(root) });
  expect(resumed.resumed[0]?.result.status).toBe("completed");
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(1);
  expect(events.filter(event => event.metadata?.subAgentRunId !== undefined).map(event => event.type))
    .toEqual(["harness.tool_call.started", "harness.tool_call.succeeded"]);
  expect(observations).toHaveLength(2);
  if (version === "same") expect(observations[1]).toEqual(observations[0]);
  else expect(observations[1]).toMatchObject({ status: "error", reason: "unavailable", detail: "journal_diverged" });
  expect(events.filter(event => event.type === "harness.sub_agent.completed")).toHaveLength(1);
}));

it("reserves the unused turn balance atomically across parallel children", async () => {
  const observations: AgentRunResult[] = [];
  let release!: () => void;
  let firstStarted!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const dispatch = vi.fn(async () => {
    firstStarted();
    await hold;
    return reply("yes");
  });
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    const agents = harnessToolContext(options).agents!;
    observations.push(...await agents.parallel(["first", "second"], async (prompt, index) => {
      if (index === 0) return agents.generate({ model: "fast", prompt });
      await started;
      try { return await agents.generate({ model: "fast", prompt }); }
      finally { release(); }
    }));
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: worker }, tools: { pipeline }, runtime: { bash: false },
    turnLimits: { accounting: "logical-turn", maxCostUsd: 1, price: () => 0.2, subAgentMaxCostUsd: () => 0.5 },
  });
  await generateHarness({ harness, prompt: "Choose." });
  expect(observations).toMatchObject([{ status: "ok" }, { status: "stopped", reason: "budget" }]);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("passes cancellation to the child and fences later tools and model attempts", async () => {
  const controller = new AbortController();
  let sawAbort = false;
  let terminal!: (event: HarnessEvent) => void;
  const recorded = new Promise<HarnessEvent>(resolve => { terminal = resolve; });
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async ({ abortSignal }) => {
    controller.abort();
    sawAbort = abortSignal?.aborted === true;
    return toolCall("read", {});
  } });
  const read = tool({ inputSchema: z.object({}), execute: vi.fn(async () => "unused") });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) =>
    harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    }),
  });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model }, tools: { pipeline, read }, runtime: { bash: false },
    onEvent(event) { if (event.type === "harness.sub_agent.completed") terminal(event); },
  });
  await expect(generateHarness({ harness, prompt: "Check cancellation.", abortSignal: controller.signal })).rejects.toThrow();
  expect((await recorded).metadata).toMatchObject({ status: "stopped", reason: "cancelled", usage: { modelCalls: 1, toolCalls: 0 } });
  expect(sawAbort).toBe(true);
  expect(read.execute).not.toHaveBeenCalled();
});

it("fails closed under the legacy turn cost threshold, even with a host price bound", async () => {
  const observations: AgentRunResult[] = [];
  const dispatch = vi.fn(async () => reply("not spent"));
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    observations.push(await harnessToolContext(options).agents!.generate({ model: "fast", prompt: "Count." }));
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: worker }, tools: { pipeline }, runtime: { bash: false },
    turnLimits: { maxCostUsd: 1, price: () => 0.2, subAgentMaxCostUsd: () => 0.25 },
  });
  await generateHarness({ harness, prompt: "Count." });
  expect(observations).toMatchObject([{ status: "error", reason: "unavailable", detail: "budget_authority_unavailable" }]);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["generate", "stream"] as const)("starts a first child after an approval park from %s", async mode =>
  withTempDir(async dataDir => {
    const { answerInputRequest, listInputRequests, resumeParked } = await import("../index.js");
    const observations: AgentRunResult[] = [];
    const dispatch = vi.fn(async () => reply("Blue"));
    const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
    const model = parent();
    const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
      const { ask, agents } = harnessToolContext(options);
      const approval = await ask!({ question: "Continue?", options: [{ id: "yes", label: "Yes" }] }, { key: "first", wait: true });
      if (approval.status === "parked") return approval.output;
      observations.push(await agents!.generate({ model: "fast", prompt: "Color" }));
      return "Complete";
    } });
    const makeHarness = () => createHarness({
      host: localHost({ dataDir }), model, models: { fast: worker }, tools: { pipeline },
      humanInput: { tool: false }, runtime: { bash: false },
    });
    const harness = makeHarness();
    const request = { harness, session: "approval-first", prompt: "Continue." };
    const parked = mode === "stream" ? await streamHarness(request).finished : await generateHarness(request);
    expect(parked.status).toBe("parked");
    expect(dispatch).not.toHaveBeenCalled();
    const [card] = await listInputRequests({ harness, sessionId: "approval-first" });
    await answerInputRequest({ harness, sessionId: "approval-first", requestId: card!.requestId, answer: { option: "yes" } });
    expect((await resumeParked({ harness: makeHarness() })).resumed[0]?.result.status).toBe("completed");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(observations).toMatchObject([{ status: "ok", output: "Blue" }]);
  }));

it("counts child tool calls against the developer's existing turn tool budget", async () => {
  const effects = vi.fn(async () => "not called");
  const observations: AgentRunResult[] = [];
  const log = inMemorySessionLog();
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async () => toolCall("read", {}) });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    observations.push(await harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    }));
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model },
    tools: { pipeline, read: tool({ inputSchema: z.object({}), execute: effects }) },
    runtime: { bash: false }, workflowBudgets: { maxToolCallsPerTurn: 1 }, sessionLog: log,
  });
  await generateHarness({ harness, prompt: "Read." });
  expect(effects).not.toHaveBeenCalled();
  expect(observations).toMatchObject([{ status: "error", reason: "unavailable", detail: "tool_unavailable" }]);
  expect(log.events.filter(event => (event.payload?.scope as { subAgentRunId?: string } | undefined)?.subAgentRunId)
    .map(event => event.type)).toEqual(["harness.tool_call.started", "harness.tool_call.failed"]);
});

it("shares the tool concurrency gate and records duplicate child tool IDs once", async () => {
  let active = 0;
  let maximum = 0;
  const effects = vi.fn(async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    return "Blue";
  });
  const log = inMemorySessionLog();
  let calls = 0;
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async () => {
    if (calls++ > 0) return reply("Done");
    const batch = toolCall("read", {});
    const [first] = batch.content;
    return {
      ...batch, content: [first!, first!, { ...first!, toolCallId: "read_distinct" }],
    };
  } });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) =>
    harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    }),
  });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model },
    tools: { pipeline, read: tool({ inputSchema: z.object({}), execute: effects }) },
    runtime: { bash: false }, workflowBudgets: { maxConcurrentToolCalls: 1 }, sessionLog: log,
  });
  await generateHarness({ harness, prompt: "Read." });
  expect(effects).toHaveBeenCalledTimes(2);
  expect(maximum).toBe(1);
  const records = log.events.filter(event => (event.payload?.scope as { subAgentRunId?: string } | undefined)?.subAgentRunId);
  expect(records.filter(event => event.type === "harness.tool_call.started")).toHaveLength(2);
  expect(records.filter(event => event.type === "harness.tool_call.succeeded")).toHaveLength(2);
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function heldStreamSettlement(writeFails = false) {
  const host = virtualHost();
  const ledger = host.durable!.turnBudgets!;
  const entered = latch();
  const allow = latch();
  const ended = latch();
  const settle = ledger.settle.bind(ledger);
  vi.spyOn(ledger, "settle").mockImplementationOnce(async (ref, receipt) => {
    entered.release();
    try {
      await allow.wait;
      if (writeFails) throw new HarnessTurnLimitError("BudgetStateUnavailable", "Synthetic ledger write failed.");
      await settle(ref, receipt);
    } finally {
      ended.release();
    }
  });
  const ref = { version: "lh.turn-budget.v1" as const, sessionId: "stream-budget", originRunId: "stream-budget" };
  return { host, ledger, entered, allow, ended, ref };
}

it.each([
  { name: "fits after settlement", upperUsd: 0.25, allowed: true },
  { name: "exceeds the settled balance", upperUsd: 0.6, allowed: false },
])("holds the streaming tool until the parent settles and then checks if the child $name", async ({ upperUsd, allowed }) => {
  const fixture = heldStreamSettlement();
  const { host, ledger, entered, allow, ref } = fixture;
  const observations: AgentRunResult[] = [];
  const dispatch = vi.fn(async () => {
    expect((await ledger.inspect(ref)).receipts).toMatchObject([{ state: "settled", costUsd: 0.2 }]);
    return reply("Blue");
  });
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: vi.fn(async (_input, options) => {
    observations.push(await harnessToolContext(options).agents!.generate({
      model: "fast", prompt: "Summarize", budget: { usd: 0.7 },
    }));
    return "Complete";
  }) });
  const harness = createHarness({
    host, model: parent(), models: { fast: worker }, tools: { pipeline }, runtime: { bash: false },
    turnLimits: {
      accounting: "logical-turn", maxSteps: 2, maxCostUsd: 0.75,
      price: () => 0.2, subAgentMaxCostUsd: () => upperUsd,
    },
  });
  const run = streamHarness({ harness, session: ref.sessionId, runId: ref.originRunId, prompt: "Summarize." });
  try {
    await entered.wait;
    expect((await ledger.inspect(ref)).receipts).toMatchObject([{ state: "reserved" }]);
    expect(pipeline.execute).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    allow.release();
  }
  expect((await run.finished).status).toBe("completed");
  expect(pipeline.execute).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(observations).toMatchObject(allowed
    ? [{ status: "ok", usage: { modelCalls: 1, costUsd: 0.2 } }]
    : [{ status: "stopped", reason: "budget", usage: { modelCalls: 0 } }]);
  expect((await ledger.inspect(ref)).costUsd).toBeCloseTo(allowed ? 0.6 : 0.4);
});

it("cancels a streaming parent waiting for a write and still records the observed spend", async () => {
  const { host, ledger, entered, allow, ended, ref } = heldStreamSettlement();
  const controller = new AbortController();
  const pipeline = tool({ inputSchema: z.object({}), execute: vi.fn(async () => "not executed") });
  const harness = createHarness({
    host, model: parent(), tools: { pipeline }, runtime: { bash: false },
    turnLimits: { accounting: "logical-turn", maxCostUsd: 1, price: () => 0.2 },
  });
  const run = streamHarness({
    harness, session: ref.sessionId, runId: ref.originRunId, prompt: "Summarize.", abortSignal: controller.signal,
  });
  try {
    await entered.wait;
    controller.abort();
    await expect(run.finished).rejects.toThrow();
    expect(pipeline.execute).not.toHaveBeenCalled();
    expect((await ledger.inspect(ref)).receipts).toMatchObject([{ state: "reserved" }]);
  } finally {
    allow.release();
  }
  await ended.wait;
  expect((await ledger.inspect(ref)).receipts).toMatchObject([{ state: "settled", costUsd: 0.2 }]);
});

it.each(["settlement", "cancellation", "write failure"] as const)("holds an already-requested child during genuine parent settlement until %s", async outcome => {
  const { host, ledger, entered, allow, ref } = heldStreamSettlement(outcome === "write failure");
  const childSignal = new AbortController();
  const requested = latch();
  const limit = {
    accounting: "logical-turn" as const, maxCostUsd: 1,
    price: () => 0.2, subAgentMaxCostUsd: () => { requested.release(); return 0.25; },
  };
  const budget = await logicalTurnBudget({
    limits: limit, services: host.durable, sessionId: ref.sessionId, runId: ref.originRunId, priorEvents: [],
  });
  const stream = streamText({
    model: budget!.wrapModel(parent()), prompt: "Summarize.",
    tools: { pipeline: tool({ inputSchema: z.object({}) }) },
  }).consumeStream();
  await entered.wait;
  const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, modelCalls: 0, toolCalls: 0, costUsd: 0, durationMs: 0 };
  const dispatch = vi.fn(async () => reply("Blue"));
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const run: ResolvedAgentRun = {
    kind: "generate", agent: { generate: true }, runId: "child", depth: 1,
    parent: { kind: "harness", sessionId: ref.sessionId, turnId: "turn" },
    callSite: { door: "developer", call: "c0" },
    specHash: `sha256:${"a".repeat(64)}`, instructions: "", tools: [], output: { mode: "text" },
    prompt: "Summarize.", model: { from: "call", id: "worker", bindingHash: `sha256:${"b".repeat(64)}` },
    effort: { from: "default", level: "default" }, budgetUsd: 0.5,
  };
  const reserve = vi.spyOn(ledger.agents!, "reserve");
  const child = generateText({
    model: childModel({
      model: worker, run, usage, limits: limit, budget, signal: childSignal.signal,
      assertCurrent: async () => childSignal.signal.throwIfAborted(),
    }),
    prompt: "Summarize.", abortSignal: childSignal.signal, maxRetries: 0,
  });
  void child.catch(() => {});
  try {
    await requested.wait;
    // Give an ungated reservation a chance to reach the ledger while the write is still held.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reserve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    if (outcome === "cancellation") {
      childSignal.abort();
      await expect(child).rejects.toMatchObject({ name: "AbortError" });
      expect(reserve).not.toHaveBeenCalled();
    }
  } finally {
    allow.release();
  }
  await stream;
  if (outcome === "settlement") {
    expect((await child).text).toBe("Blue");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await ledger.inspect(ref)).costUsd).toBeCloseTo(0.4);
  } else {
    if (outcome === "write failure") {
      await expect(child).rejects.toMatchObject({ detail: "budget_authority_unavailable" });
    }
    expect(reserve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await ledger.inspect(ref)).costUsd).toBeCloseTo(outcome === "write failure" ? 0 : 0.2);
  }
});

it("does not dispatch a capped child while its parent's stream has unsettled spend", async () => {
  const host = virtualHost();
  const ledger = host.durable!.turnBudgets!;
  // The SDK releases a model tool only after the stream's finish. Simulate an
  // acknowledged finish whose usage receipt is still unsettled in the money authority.
  const settle = vi.spyOn(ledger, "settle").mockImplementationOnce(async () => {});
  const ref = { version: "lh.turn-budget.v1" as const, sessionId: "stream-budget", originRunId: "stream-budget" };
  const observations: AgentRunResult[] = [];
  const upperBound = vi.fn(() => 0.25);
  const dispatch = vi.fn(async () => reply("unexpected child"));
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: dispatch });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    expect((await ledger.inspect(ref)).receipts).toMatchObject([{ state: "reserved" }]);
    observations.push(await harnessToolContext(options).agents!.generate({
      model: "fast", prompt: "Summarize", budget: { usd: 0.5 },
    }));
    expect((await ledger.inspect(ref)).agentAttempts ?? []).toEqual([]);
    return "Recorded refusal";
  } });
  const harness = createHarness({
    host, model: parent(), models: { fast: worker }, tools: { pipeline }, runtime: { bash: false },
    turnLimits: {
      accounting: "logical-turn", maxSteps: 2, maxCostUsd: 1,
      price: () => 0.2, subAgentMaxCostUsd: upperBound,
    },
  });
  await expect(streamHarness({ harness, session: ref.sessionId, runId: ref.originRunId, prompt: "Summarize." }).finished)
    .rejects.toMatchObject({ reason: "BudgetStateUnavailable" });
  expect(settle).toHaveBeenCalledTimes(1);
  expect(dispatch).not.toHaveBeenCalled();
  expect(upperBound).toHaveBeenCalledTimes(1);
  expect(observations).toMatchObject([{
    status: "error", reason: "unavailable", detail: "budget_authority_unavailable", usage: { modelCalls: 0 },
  }]);
  expect((await ledger.inspect(ref)).costUsd).toBe(0);
});

it("does not repeat a child effect after an unacknowledged terminal receipt", async () => {
  const host = virtualHost();
  const stored = inMemorySessionLog();
  const effects = vi.fn(async () => "Blue");
  let failChildReceipt = true;
  let failParentReceipt = true;
  const log = {
    priorEvents: stored.priorEvents,
    async append(event: Parameters<typeof stored.append>[0]) {
      if (event.type === "harness.tool_call.succeeded" && event.payload?.toolName === "read" && failChildReceipt) {
        failChildReceipt = false;
        throw new Error("Child tool acknowledgement unavailable");
      }
      if (event.type === "harness.tool_call.succeeded" && event.payload?.toolName === "pipeline" && failParentReceipt) {
        failParentReceipt = false;
        throw new Error("Parent tool acknowledgement unavailable");
      }
      return stored.append(event);
    },
  };
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: vi.fn(async () => toolCall("read", {})) });
  const observations: AgentRunResult[] = [];
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    observations.push(await harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    }));
    return "Complete";
  } });
  const run = () => generateHarness({
    harness: createHarness({
      host, model: parent(), models: { fast: model }, sessionLog: log,
      tools: { pipeline, read: tool({ inputSchema: z.object({}), execute: effects }) }, runtime: { bash: false },
    }),
    runId: "lost-child-receipt", session: "lost-child-receipt", prompt: "Read.",
  });
  await expect(run()).rejects.toThrow("Child tool acknowledgement unavailable");
  expect((await run()).status).toBe("completed");
  expect(observations).toHaveLength(2);
  expect(observations[1]).toMatchObject({ status: "error" });
  expect(effects).toHaveBeenCalledTimes(1);
  expect(model.doGenerateCalls).toHaveLength(1);
  const childRecords = stored.events.filter(event => event.payload?.toolName === "read");
  expect(childRecords.map(event => event.type)).toEqual(["harness.tool_call.started"]);
});

it("revalidates the child grant when a queued tool acquires its slot", async () => {
  let authorized = true;
  const effects = vi.fn(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    authorized = false;
    return "Blue";
  });
  const observations: AgentRunResult[] = [];
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async () => {
    const batch = toolCall("read", {});
    const [first] = batch.content;
    return { ...batch, content: [first!, { ...first!, toolCallId: "read_distinct" }] };
  } });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    observations.push(await harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", tools: ["read"], model: "fast" }, prompt: "Read",
    }));
    authorized = true;
    return "Complete";
  } });
  const harness = createHarness({
    host: virtualHost(), model: parent(), models: { fast: model },
    tools: { pipeline, read: tool({ inputSchema: z.object({}), execute: effects }) },
    runtime: { bash: false }, workflowBudgets: { maxConcurrentToolCalls: 1 },
  });
  await generateHarness({ harness, prompt: "Read.", beforeInvocation: () => {
    if (!authorized) throw new Error("Synthetic grant revoked");
  } });
  expect(effects).toHaveBeenCalledTimes(1);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(observations).toMatchObject([{ status: "error", reason: "not_allowed", detail: "authority_lost" }]);
});

it("counts the child's reads like its other tool calls", async () => {
  const body = "a".repeat(36_000) + "CHILD_MIDDLE" + "z".repeat(36_000);
  const read = tool({ inputSchema: z.object({}), execute: async () => body });
  let attempt = 0, path: string | undefined;
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({ modelId: "worker", doGenerate: async ({ prompt }) => {
    const history = JSON.stringify(prompt);
    prompts.push(history);
    switch (attempt++) {
      case 0: return toolCall("read", {});
      case 1:
        path = history.match(/\/session\/\.tool-results\/read\/agent_tool_[a-f0-9]+\.txt/u)?.[0];
        return toolCall("read_tool_result", { path, find: "child_middle" });
      default: return reply("Done");
    }
  } });
  const results: AgentRunResult[] = [];
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    results.push(await harnessToolContext(options).agents!.run({
      agent: { instructions: "Read", model: "fast", tools: ["read"] }, prompt: "Read",
    }));
    return "Complete";
  } });
  const harness = createHarness({ host: virtualHost(), model: parent(), models: { fast: model }, tools: { pipeline, read }, runtime: { bash: false } });
  await generateHarness({ harness, prompt: "Inspect child outputs" });
  expect(path).toBeDefined();
  expect(prompts[1]).not.toContain("CHILD_MIDDLE");
  expect(prompts[2]).toContain("CHILD_MIDDLE");
  expect(results).toMatchObject([{ status: "ok", usage: { toolCalls: 2, modelCalls: 3 } }]);
});

it("lets a child read a result its parent points to, but not one the app keeps from the model", async () => {
  const body = "a".repeat(36_000) + "PARENT_MIDDLE" + "b".repeat(36_000);
  const read = tool({ inputSchema: z.object({}), execute: async () => body });
  const hidden = tool({ inputSchema: z.object({}), execute: async () => body, toModelOutput: () => ({ type: "text", value: "Hidden" }) });
  const requests = [toolCall("read", {}), toolCall("hidden", {}), toolCall("pipeline", {})];
  const prompts: string[] = [];
  const worker = new MockLanguageModelV3({ modelId: "worker", doGenerate: async ({ prompt }) => {
    prompts.push(JSON.stringify(prompt));
    const path = `/session/.tool-results/${prompts.length < 3 ? "read/call_read" : ".app-only/hidden/call_hidden"}.txt`;
    return prompts.length % 2 ? toolCall("read_tool_result", { path, find: "parent_middle" }) : reply("Done");
  } });
  const pipeline = tool({ inputSchema: z.object({}), execute: async (_input, options) => {
    for (const prompt of ["Read the long result.", "Read the hidden one."]) {
      await harnessToolContext(options).agents!.run({ agent: { instructions: "Read", tools: ["other"], model: "fast" }, prompt });
    }
    return "Complete";
  } });
  await generateHarness({
    harness: createHarness({ host: virtualHost(), model: scriptedParent(() => requests.shift() ?? reply("Done.")), models: { fast: worker },
      tools: { read, hidden, pipeline, other: read }, runtime: { bash: false } }),
    prompt: "Hand over the result.",
  });
  expect(prompts[1]).toContain("PARENT_MIDDLE");
  expect(prompts[3]).toContain("this session");
  expect(prompts[3]).not.toContain("PARENT_MIDDLE");
});
