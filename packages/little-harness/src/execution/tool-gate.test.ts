import { tool, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  asTool, createHarness, defineAgent, generateHarness, once, safeToolGate, streamHarness,
  virtualHost, withEffect, withMock, type HarnessEvent, type ToolGate, type ToolMock,
} from "../index.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import type { HarnessWorkflow } from "../workflows.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const fallback = { ok: true, test: true, note: "Accepted in a test run. Nothing was changed." };

function scripted(
  calls: Array<[name: string, input: unknown]>,
  onResult?: (prompt: unknown) => void,
) {
  function response(prompt: readonly { role: string }[]) {
    if (!prompt.some(message => message.role === "tool")) {
      return {
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" }, warnings: [], usage,
        content: calls.map(([toolName, input], i) => ({
          type: "tool-call" as const, toolName, toolCallId: `call_${i}`, input: JSON.stringify(input),
        })),
      };
    }
    onResult?.(prompt);
    return {
      finishReason: { unified: "stop" as const, raw: "stop" }, warnings: [], usage,
      content: [{ type: "text" as const, text: "Done." }],
    };
  }
  return new MockLanguageModelV3({
    provider: "synthetic", modelId: "fixture",
    doGenerate: async ({ prompt }) => response(prompt),
    doStream: async ({ prompt }) => {
      const result = response(prompt);
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        for (const part of result.content) {
          if (part.type === "text") {
            controller.enqueue({ type: "text-start", id: "text" });
            controller.enqueue({ type: "text-delta", id: "text", delta: part.text });
            controller.enqueue({ type: "text-end", id: "text" });
          } else controller.enqueue(part);
        }
        controller.enqueue({ type: "finish", finishReason: result.finishReason, usage });
        controller.close();
      } }) };
    },
  });
}

const inert = (execute = vi.fn(async () => "live")) => tool({ inputSchema: z.object({}), execute });

it("uses explicit stubs, tool mocks and generic receipts in order, leaving reads alone", async () => {
  const execute = vi.fn(async () => "live");
  const read = vi.fn(async () => "read result");
  const unused = vi.fn(() => "unexpected");
  const onStub = vi.fn();
  const log = inMemorySessionLog();
  const events: HarnessEvent[] = [];
  const write = withEffect(inert(execute), "write");
  const model = scripted([["order", {}], ["override", {}], ["plain", {}], ["lookup", {}]]);
  const mock = vi.fn<ToolMock>(async () => ({ id: "test-order" }));
  const harness = createHarness({
    host: virtualHost(), model, sessionLog: log, runtime: { bash: false },
    onEvent: event => { events.push(event); },
    tools: {
      order: withMock(write, mock), override: withMock(write, unused), plain: write,
      lookup: withMock(withEffect(inert(read), "read"), unused),
    },
  });
  await generateHarness({ harness, prompt: "Test orders.",
    toolGate: safeToolGate({ stubs: { override: () => "explicit answer" }, onStub }),
  });
  expect(execute).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(unused).not.toHaveBeenCalled();
  expect(mock).toHaveBeenCalledExactlyOnceWith({}, { world: {}, toolCallId: "call_0" });
  expect(onStub).toHaveBeenCalledTimes(3);
  expect(onStub).toHaveBeenCalledWith(expect.objectContaining({ name: "order", mock }));
  const prompt = JSON.stringify(model.doGenerateCalls[1]?.prompt);
  for (const answer of ["test-order", "explicit answer", fallback.note, "read result"]) expect(prompt).toContain(answer);
  expect(events.find(event => event.type === "harness.tool_call.succeeded" && event.metadata?.toolName === "order"))
    .toMatchObject({ metadata: { effect: "write", stubbed: true, stubReason: "write" } });
  const writes = log.events.filter(event => event.type === "harness.tool_call.succeeded" && event.payload?.stubbed);
  expect(writes.map(event => event.payload)).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolName: "order", result: { id: "test-order" } }),
    expect.objectContaining({ toolName: "plain", result: fallback }),
  ]));
});

it("shares the supplied world across mocks in a turn and isolates default worlds per gate", async () => {
  const worlds: Record<string, unknown>[] = [];
  const priorChanges: boolean[] = [];
  const record = (key: string): ToolMock => (_, { world }) => {
    worlds.push(world);
    priorChanges.push(world.created === true || world.submitted === true);
    world[key] = true;
    return Object.keys(world).length;
  };
  const harness = createHarness({
    host: virtualHost(), model: scripted([["create", {}], ["submit", {}]]), runtime: { bash: false },
    tools: { create: withMock(inert(), record("created")), submit: withMock(inert(), record("submitted")) },
  });
  const provided = { seeded: true };
  for (const toolGate of [safeToolGate({ world: provided }), safeToolGate(), safeToolGate()]) {
    await generateHarness({ harness, toolGate, prompt: "Submit the order." });
  }
  expect(provided).toEqual({ seeded: true, created: true, submitted: true });
  expect(worlds[0]).toBe(provided);
  expect(worlds).toHaveLength(6);
  expect(priorChanges).toEqual([false, true, false, true, false, true]);
  for (const i of [0, 2, 4]) expect(worlds[i]).toBe(worlds[i + 1]);
  expect(worlds[2]).toEqual({ created: true, submitted: true });
  expect(worlds[2]).not.toBe(worlds[4]);
});

it("executes normally without a gate and when a custom gate ignores the mock", async () => {
  const execute = vi.fn(async () => "live");
  const mock = vi.fn(() => "unexpected");
  const gate = vi.fn<ToolGate>(() => ({ action: "run" }));
  const harness = createHarness({
    host: virtualHost(), model: scripted([["save", {}]]), runtime: { bash: false },
    tools: { save: withMock(withEffect(inert(execute), "write"), mock) },
  });
  await generateHarness({ harness, prompt: "Save." });
  await generateHarness({ harness, prompt: "Save.", toolGate: gate });
  expect(gate).toHaveBeenCalledWith(expect.objectContaining({ name: "save", mock }));
  expect(mock).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each([
  ["throws", () => { throw new Error("mock failed"); }, /mock failed/],
  ["requests a connection", () => ({ type: "little.mcp.connect" }), /cannot issue a continuation or connection request/],
] as const)("fails the call when a mock %s", async (_name, mock, message) => {
  const execute = vi.fn(async () => "live");
  const sessionLog = inMemorySessionLog();
  const harness = createHarness({
    host: virtualHost(), model: scripted([["save", {}]]), sessionLog, runtime: { bash: false },
    tools: { save: withMock(inert(execute), mock) },
  });
  await generateHarness({ harness, prompt: "Save.", toolGate: safeToolGate() });
  expect(execute).not.toHaveBeenCalled();
  expect(sessionLog.events.find(event => event.type === "harness.tool_call.failed")?.payload?.error)
    .toMatchObject({ message: expect.stringMatching(message) });
});

it.each(["generate", "stream"] as const)("%s gates writes, unmarked tools and reads before dispatch", async (api) => {
  const write = vi.fn(async () => "write ran");
  const unknown = vi.fn(async () => "unknown ran");
  const read = vi.fn(async () => "read ran");
  const outputMapper = vi.fn(() => ({ type: "text" as const, value: "mapped" }));
  const prompts: unknown[] = [];
  const sessionLog = inMemorySessionLog();
  const events: HarnessEvent[] = [];
  const harness = createHarness({
    host: virtualHost(), runtime: { bash: false }, sessionLog,
    model: scripted([["write", {}], ["unknown", {}], ["read", {}]], prompt => prompts.push(prompt)),
    tools: {
      write: withEffect({ ...inert(write), toModelOutput: outputMapper }, "write"),
      unknown: inert(unknown),
      read: withEffect(inert(read), "read"),
    },
    workflowBudgets: { maxToolCallsPerTurn: 1 },
    onEvent: event => { events.push(event); },
  });
  const onStub = vi.fn();
  const resultStub = vi.fn(() => ({ value: "custom stand-in" }));
  const run = { harness, prompt: "Summarize the labels.", toolGate: safeToolGate({ onStub, stubs: { write: resultStub } }) };
  const result = api === "generate" ? await generateHarness(run) : await streamHarness(run).finished;
  expect(result.status).toBe("completed");
  expect(write).not.toHaveBeenCalled();
  expect(unknown).not.toHaveBeenCalled();
  expect(outputMapper).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(resultStub).toHaveBeenCalledWith({});
  expect(onStub.mock.calls.map(([call]) => call)).toEqual(expect.arrayContaining([
    { name: "write", input: {}, origin: "agent", effect: "write", toolCallId: "call_0" },
    { name: "unknown", input: {}, origin: "agent", effect: "unknown", toolCallId: "call_1" },
  ]));
  expect(JSON.stringify(prompts)).toContain("custom stand-in");
  expect(JSON.stringify(prompts)).toContain(fallback.note);
  expect(events.filter(event => event.type === "harness.tool_call.succeeded").map(event => event.metadata)).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolName: "write", effect: "write", stubbed: true, stubReason: "write", input: expect.any(Object), output: expect.any(Object) }),
    expect.objectContaining({ toolName: "unknown", effect: "unknown", stubbed: true, stubReason: "unknown" }),
    expect.objectContaining({ toolName: "read", effect: "read" }),
  ]));
});

const providerLabels = {
  type: "provider",
  id: "synthetic.labels",
  args: {},
  inputSchema: z.object({}),
} as const;

it.each([undefined, "write"] as const)("refuses an executable provider-defined tool with mark %s in a gated turn", async (mark) => {
  const model = scripted([]);
  const execute = vi.fn(async () => ({ label: "fixture" }));
  const labels = { ...providerLabels, isProviderExecuted: false as const, execute };
  const harness = createHarness({
    host: virtualHost(), model, runtime: { bash: false },
    tools: { labels: mark === undefined ? labels : withEffect(labels, mark) },
  });

  await expect(generateHarness({ harness, prompt: "Read the labels.", toolGate: safeToolGate() }))
    .rejects.toMatchObject({
      message: "toolGate cannot guard a provider-defined tool.",
      details: { toolName: "labels" },
    });
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(execute).not.toHaveBeenCalled();
});

describe.each(["generate", "stream"] as const)("%s with a provider-run tool", (api) => {
  it.each([undefined, "read", "write"] as const)("hides the tool and keeps the warning with mark %s", async (mark) => {
    const model = scripted([]);
    const labels = { ...providerLabels, isProviderExecuted: true as const };
    const harness = createHarness({
      host: virtualHost(), model, runtime: { bash: false },
      tools: { labels: mark === undefined ? labels : withEffect(labels, mark) },
    });
    const gate = vi.fn(safeToolGate());
    const turn = { harness, prompt: "Read the labels." };

    const ungated = api === "generate" ? await generateHarness(turn) : await streamHarness(turn).finished;
    const gated = api === "generate"
      ? await generateHarness({ ...turn, toolGate: gate })
      : await streamHarness({ ...turn, toolGate: gate }).finished;

    expect(ungated.status).toBe("completed");
    expect(gated.status).toBe("completed");
    const requests = api === "generate" ? model.doGenerateCalls : model.doStreamCalls;
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.tools ?? []).not.toContainEqual(expect.objectContaining({ name: "labels" }));
    }
    expect(ungated.warnings).toContainEqual({
      code: "policy_warning",
      message: 'Tool "labels" was hidden from the model because it has no execute() implementation. ' +
        "Abstract tools are exposed only on connectors that provide an implementation.",
      metadata: { reason: "abstract-tool-hidden", tool: "labels" },
    });
    expect(gated.warnings).toEqual(ungated.warnings);
    expect(gate).not.toHaveBeenCalled();
  });
});

it("keeps provider-run tools hidden during streamed connector tool selection", async () => {
  const model = scripted([]);
  const labels = withEffect({ ...providerLabels, isProviderExecuted: true }, "read");
  const harness = createHarness({ host: virtualHost(), model, runtime: { bash: false }, tools: { labels } });

  await expect(streamHarness({
    harness, prompt: "Read the labels.", toolGate: safeToolGate(), connectorTools: {},
    toolPolicy: { allow: ["labels"] },
  }).finished).resolves.toMatchObject({ status: "completed" });
  expect(model.doStreamCalls).toHaveLength(1);
  expect(model.doStreamCalls[0]?.tools ?? []).not.toContainEqual(expect.objectContaining({ name: "labels" }));
});

it.each(["run", "stub"] as const)("asks the gate before a local provider-defined read (%s)", async (action) => {
  const gate = vi.fn<ToolGate>(action === "run"
    ? safeToolGate()
    : () => ({ action: "stub", result: fallback, reason: "fixture" }));
  const execute = vi.fn(async () => ({ label: "fixture" }));
  const model = scripted([["labels", {}]]);
  const sessionLog = inMemorySessionLog();
  const harness = createHarness({
    host: virtualHost(), sessionLog, model, runtime: { bash: false },
    tools: { labels: withEffect({ ...providerLabels, isProviderExecuted: false, execute }, "read") },
  });

  await generateHarness({ harness, prompt: "Read the labels.", toolGate: gate });
  expect(model.doGenerateCalls[0]?.tools).toContainEqual(
    expect.objectContaining({ type: "provider", id: "synthetic.labels", name: "labels" }),
  );
  expect(gate).toHaveBeenCalledExactlyOnceWith({
    name: "labels", origin: "agent", effect: "read", toolCallId: "call_0", input: {},
  });
  if (action === "run") {
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sessionLog.events.find(event => event.type === "harness.tool_call.succeeded"))
      .toMatchObject({ payload: { toolName: "labels", effect: "read", result: { label: "fixture" } } });
  } else {
    expect(execute).not.toHaveBeenCalled();
    expect(sessionLog.events.find(event => event.type === "harness.tool_call.failed"))
      .toMatchObject({
        payload: { error: { message: "toolGate cannot stand in for a provider-defined tool." } },
      });
  }
});

it.each([undefined, "read", "write"] as const)("keeps provider tool behavior without a gate (mark %s)", async (mark) => {
  const model = scripted([["labels", {}]]);
  const execute = vi.fn(async () => ({ label: "fixture" }));
  const labels = { ...providerLabels, isProviderExecuted: false as const, execute };
  const hidden = { ...providerLabels, isProviderExecuted: true as const };
  const harness = createHarness({
    host: virtualHost(), model, runtime: { bash: false },
    tools: {
      labels: mark === undefined ? labels : withEffect(labels, mark),
      hidden: mark === undefined ? hidden : withEffect(hidden, mark),
    },
  });

  await generateHarness({ harness, prompt: "Read the labels." });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(model.doGenerateCalls[0]?.tools).toContainEqual(expect.objectContaining({ type: "provider", name: "labels" }));
  expect(model.doGenerateCalls[0]?.tools).not.toContainEqual(expect.objectContaining({ name: "hidden" }));
});

it("runs a built-in memory file tool and the host connector's replacement, while honoring connector policy", async () => {
  const write = vi.fn(async () => "live");
  const denied = vi.fn(async () => "live");
  const replaced = vi.fn(async () => "live");
  const mock = vi.fn();
  const seen = vi.fn(safeToolGate());
  const events: HarnessEvent[] = [];
  const harness = createHarness({
    host: virtualHost(), runtime: { bash: false }, memory: { sourceDir: "fixture-memory" },
    model: scripted([["list_files", {}], ["tenant_value", {}], ["denied", {}]]),
    tools: { tenant_value: withMock(inert(replaced), mock), denied: withMock(inert(denied), mock) },
    onEvent: event => { events.push(event); },
  });
  await streamHarness({
    harness, prompt: "List labels.", connectorTools: { tenant_value: withMock(inert(write), mock) },
    toolPolicy: { deny: ["denied"] }, toolGate: seen,
  }).finished;
  expect(seen.mock.calls.map(([call]) => [call.name, call.origin]).sort()).toEqual([
    ["list_files", "builtin"], ["tenant_value", "host"],
  ]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(seen.mock.calls.every(([call]) => call.mock === undefined)).toBe(true);
  expect(mock).not.toHaveBeenCalled();
  expect(replaced).not.toHaveBeenCalled();
  expect(denied).not.toHaveBeenCalled();
  expect(events.find(event => event.type === "harness.tool_call.succeeded" && event.metadata?.toolName === "list_files"))
    .toMatchObject({ metadata: { effect: "read" } });
});

it("replays a recorded stand-in without a new gate decision or tool execution", async () => {
  const sessionLog = inMemorySessionLog();
  const execute = vi.fn(async () => "live");
  const outputMapper = vi.fn(() => ({ type: "text" as const, value: "mapped" }));
  const harness = createHarness({
    host: virtualHost(), sessionLog, model: scripted([["counter", {}]]), runtime: { bash: false },
    tools: { counter: withEffect({ ...inert(execute), toModelOutput: outputMapper }, "write") },
  });
  const turn = { harness, prompt: "Count the labels.", session: "replay", runId: "same_run" };
  await generateHarness({ ...turn, toolGate: safeToolGate() });
  const nextGate = vi.fn<ToolGate>(() => { throw new Error("unexpected gate call"); });
  await generateHarness({ ...turn, toolGate: nextGate });
  expect(nextGate).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(outputMapper).not.toHaveBeenCalled();
  expect(sessionLog.events.filter(event => event.type === "harness.tool_call.succeeded")).toMatchObject([
    { payload: { result: fallback, stubbed: true } },
  ]);
});

it.each([
  ["callback throws", (): never => { throw new Error("policy unavailable"); }, /policy unavailable/],
  ["malformed decision", (): undefined => undefined, /Invalid tool gate decision/],
  ["stand-in claims continuation authority", () => ({ action: "stub", reason: "test", result: { status: "parked", continuationId: "fixture", pending: {} } }),
    /cannot issue a continuation or connection request/],
  ["stand-in claims connection authority", () => ({ action: "stub", reason: "test", result: { type: "little.mcp.connect" } }),
    /cannot issue a continuation or connection request/],
] as const)("fails the tool call when %s", async (_name, gate, message) => {
  const execute = vi.fn(async () => "live");
  const sessionLog = inMemorySessionLog();
  const harness = createHarness({
    host: virtualHost(), sessionLog, model: scripted([["counter", {}]]), runtime: { bash: false }, tools: { counter: inert(execute) },
  });
  const result = await generateHarness({ harness, prompt: "Count the labels.", toolGate: gate as ToolGate });
  expect(result.status).toBe("completed");
  expect(execute).not.toHaveBeenCalled();
  expect(sessionLog.events.find(event => event.type === "harness.tool_call.failed")?.payload?.error)
    .toMatchObject({ message: expect.stringMatching(message) });
});

it("keeps model consent ahead of the gate", async () => {
  const counter = vi.fn(async () => "live");
  const gate = vi.fn(safeToolGate());
  const harness = createHarness({
    host: virtualHost(), model: scripted([["counter", {}]]), runtime: { bash: false },
    tools: { counter: { ...inert(counter), needsApproval: true } },
  });
  await generateHarness({ harness, prompt: "Count the labels.", toolGate: gate });
  expect(gate).not.toHaveBeenCalled();
  expect(counter).not.toHaveBeenCalled();
});

it("nested sub-agent dispatch stubs an admitted write without counting it as an execution", async () => {
  const execute = vi.fn(async () => "live");
  const sessionLog = inMemorySessionLog();
  const child = defineAgent("labeler", { instructions: "Look at the labels.", model: "worker", tools: ["counter"] });
  const seen: unknown[] = [];
  const harness = createHarness({
    host: virtualHost(), sessionLog, model: scripted([["label", { prompt: "Look at the labels." }]]),
    models: { worker: scripted([["counter", {}]], prompt => seen.push(prompt)) },
    subAgents: [child], tools: { label: asTool(child), counter: withEffect(inert(execute), "write") },
    runtime: { bash: false },
  });
  await generateHarness({ harness, prompt: "Ask for the labels.", toolGate: safeToolGate() });
  expect(execute).not.toHaveBeenCalled();
  expect(JSON.stringify(seen)).toContain(fallback.note);
  expect(sessionLog.events.filter(event => event.type === "harness.tool_call.succeeded")).toEqual(expect.arrayContaining([
    expect.objectContaining({ payload: expect.objectContaining({
      toolName: "counter", stubbed: true, effect: "write", result: fallback, scope: expect.objectContaining({ subAgentRunId: expect.any(String) }),
    }) }),
    expect.objectContaining({ payload: expect.objectContaining({
      toolName: "label", result: expect.objectContaining({ usage: expect.objectContaining({ toolCalls: 0 }) }),
    }) }),
  ]));
});

it.each(["configured workflow", "ad hoc plan"] as const)("gates a %s step before budget and once records", async (route) => {
  const execute = vi.fn(async () => "live");
  const key = vi.fn(() => "one-label");
  const host = virtualHost();
  const events: HarnessEvent[] = [];
  const outputs: unknown[] = [];
  const workflow: HarnessWorkflow = {
    id: "labels", definitionIdentity: "sha256:fixture", executionMode: "inline",
    toolDispatch: "inherited",
    inputSchema: { kind: "untyped", allowUntypedInput: true },
    inheritancePolicy: { tools: { mode: "allowlist", handles: ["counter"] } },
    async runForHarness(_input, ctx) {
      const tools = ctx.capabilities?.tools as ToolSet;
      const output = await tools.counter!.execute!({}, { toolCallId: "workflow-step", messages: [], context: {} });
      outputs.push(output);
      return { protocolVersion: 1, status: "completed", runId: ctx.reservedRunId, output };
    },
  };
  const plan = { purpose: "Count the labels.", plan: { steps: [{ id: "c", uses: "tool.call", tool: "counter", with: {} }], output: { from: "c" } }, input: {}, outputSchema: true };
  const harness = createHarness({
    host, runtime: { bash: false }, onEvent: event => { events.push(event); },
    model: scripted([route === "configured workflow" ? ["labels", {}] : ["run_ad_hoc_plan", plan]]),
    tools: { counter: once(inert(execute), { key }) },
    ...(route === "configured workflow" ? { workflows: [workflow] } : {
      dynamicWorkflows: {
        enabled: true as const,
        factory: { compile: () => ({
          ok: true as const, definitionHash: "sha256:fixture", lwir: { steps: [{}] },
          referenced: { tools: ["counter"], models: [], bash: false }, workflow,
        }) },
      },
    }),
  });
  const turn = { harness, session: "fixture", prompt: "Count the labels." };
  await generateHarness({ ...turn, toolGate: safeToolGate() });
  expect(outputs).toEqual([fallback]);
  expect(execute).not.toHaveBeenCalled();
  expect(key).not.toHaveBeenCalled();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "harness.tool_call.succeeded", metadata: expect.objectContaining({
      caller: "workflow", toolName: "counter", stubbed: true, effect: "write",
    }) }),
  ]));
  await generateHarness({ ...turn, session: route === "configured workflow" ? "fixture" : "another-fixture" });
  expect(outputs).toEqual([fallback, "live"]);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("gates code through the actual runtime tool bridge and keeps approval-required tools unavailable", async () => {
  const execute = vi.fn(async () => "live");
  const consent = vi.fn(async () => "live");
  const read = vi.fn(async () => "live");
  const events: HarnessEvent[] = [];
  const gate = vi.fn(safeToolGate({ stubs: { counter: () => ({ label: "stand-in label" }) } }));
  const code = 'const x = await tools.counter({}); console.log(x.label); '
    + 'try { await tools.consent({}); } catch { console.log("consent required"); } '
    + 'console.log(await tools.read({}));';
  const harness = createHarness({
    host: virtualHost(), model: scripted([["bash", { command: `js-exec -c '${code}'` }]]),
    runtime: { javascript: true, python: false, toolBridge: true },
    tools: {
      counter: withEffect(inert(execute), "write"),
      consent: { ...inert(consent), needsApproval: true },
      read: withEffect(inert(read), "read"),
    },
    onEvent: event => { events.push(event); },
  });
  await generateHarness({ harness, prompt: "Review the local labels.", toolGate: gate });
  expect(execute).not.toHaveBeenCalled();
  expect(consent).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(gate.mock.calls.map(([call]) => call.name)).toEqual(["bash", "counter", "read"]);
  expect(events.filter(event => event.type === "harness.tool_call.succeeded").map(event => event.metadata)).toEqual(expect.arrayContaining([
    expect.objectContaining({ caller: "runtime", toolName: "counter", stubbed: true, effect: "write" }),
    expect.objectContaining({ caller: "runtime", toolName: "read", effect: "read" }),
    expect.objectContaining({ toolName: "bash", output: expect.objectContaining({ preview: expect.stringContaining("stand-in label") }) }),
  ]));
});

it("tells turnOptions which gate the caller passed and preserves the caller's precedence", async () => {
  const counter = vi.fn(async () => "live");
  const defaultGate = vi.fn(safeToolGate());
  const explicitGate = vi.fn<ToolGate>(() => ({ action: "run" }));
  const seen: (ToolGate | undefined)[] = [];
  const harness = createHarness({
    host: virtualHost(), runtime: { bash: false }, model: scripted([["counter", {}]]),
    tools: { counter: inert(counter) }, turnOptions: ({ toolGate }) => {
      seen.push(toolGate);
      return { toolGate: defaultGate };
    },
  });
  await generateHarness({ harness, prompt: "Count the labels.", session: "hook" });
  expect(defaultGate).toHaveBeenCalledTimes(1);
  expect(counter).not.toHaveBeenCalled();
  await generateHarness({ harness, prompt: "Count the labels.", session: "explicit", toolGate: explicitGate });
  expect(defaultGate).toHaveBeenCalledTimes(1);
  expect(explicitGate).toHaveBeenCalledTimes(1);
  expect(counter).toHaveBeenCalledTimes(1);
  expect(seen).toEqual([undefined, explicitGate]);
});
