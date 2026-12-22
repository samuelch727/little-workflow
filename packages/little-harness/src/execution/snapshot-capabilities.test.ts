import { asSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { digest } from "../harness-contract-v1/harness.js";
import { answerInputRequest, listInputRequests } from "../human-input/answers.js";
import {
  createHarness, createHarnessCodeHooks, createHarnessSnapshotRegistry, generateHarness, streamHarness,
  type CodeToolInstallation, type HarnessCodeHooks, type HarnessEvent, type PinnedCodeFlow,
} from "../index.js";
import { localHost } from "../local-host/index.js";
import type { CodeToolCallResult } from "../reviewer-code-contract.js";
import type { SnapshotCapabilityUse, SnapshotMcpOperation } from "../snapshot-capabilities.js";
import { legacyCodeToolSnapshot } from "../test/legacy-code-tool-snapshot.js";
import { withTempDir } from "../test/temp.js";
import { resumeParked } from "./resume-parked.js";
import { parkedTurnDecision } from "./parked-turns.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const build = digest("installed build");
const layer = { id: "layer_reference", harnessDir: "/persistent/reference", maxIndexBytes: 200 };
const file = layer.harnessDir + "/guide.md";
const toolchain = {
  compilerHash: build, compilerOptionsHash: build, runnerAbiHash: build, typesModuleHash: build,
};
const policy = {
  capabilityPolicyHash: build, fallbackPolicyHash: build, flowPolicyHash: build, limitsPolicyHash: build,
};
const brokerFile = "broker.ts";
type Step = { toolName: string; input: unknown } | { text: string };
type ProviderInput = Parameters<MockLanguageModelV3["doGenerate"]>[0];

function modelFor(steps: readonly Step[], seen: ProviderInput[]) {
  const respond = (input: ProviderInput) => {
    seen.push(input);
    const step = steps[seen.length - 1];
    if (!step) throw new Error("The scripted model received an unexpected request.");
    return "text" in step
      ? { content: [{ type: "text" as const, text: step.text }], finishReason: { unified: "stop" as const, raw: "stop" } }
      : {
          content: [{ type: "tool-call" as const, toolCallId: "call_" + seen.length, toolName: step.toolName, input: JSON.stringify(step.input) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        };
  };
  return new MockLanguageModelV3({
    provider: "fixture",
    modelId: "capabilities",
    doGenerate: async input => ({ ...respond(input), usage, warnings: [] }),
    doStream: async input => {
      const response = respond(input);
      return { stream: new ReadableStream({
        start(controller) {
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
        },
      }) };
    },
  });
}

async function fixture(dir: string, steps: readonly Step[], format: 1 | 2, brokerCalls: readonly string[] = [], hookProfile = false,
  ownerMaxSteps?: number) {
  const seen: ProviderInput[] = [];
  const model = modelFor(steps, seen);
  const calls: string[] = [];
  const uses: SnapshotCapabilityUse[] = [];
  const codeUses: Parameters<CodeToolInstallation["authorize"]>[1][] = [];
  const hookUses: { entry: string; input: unknown }[] = [];
  const brokerResults: CodeToolCallResult[] = [];
  const loads: string[] = [];
  const delivered: string[] = [];
  const humanInput = {
    tool: false as const,
    deliver: async ({ question }: { question: string }) => { delivered.push(question); },
  };
  const ask = tool({
    inputSchema: z.strictObject({}),
    execute: async (_input, options: { ask?: import("../human-input/types.js").HumanInputAsk }) => {
      const result = await options.ask!({ question: "Which fixture label should we use?" }, { key: "fixture-label", wait: true });
      return result.status === "parked" ? result.output : { answer: result.answer?.text ?? "" };
    },
  });
  const ordinary = tool({ inputSchema: z.strictObject({}), execute: async () => ({ ok: true }) });
  const inputSchema = z.strictObject({ id: z.string() });
  const outputSchema = z.strictObject({ isError: z.literal(false), content: z.array(z.strictObject({ type: z.literal("text"), text: z.string() })) });
  const schema = digest(JSON.parse(JSON.stringify({
    inputSchema: await asSchema(inputSchema).jsonSchema,
    outputSchema: await asSchema(outputSchema).jsonSchema,
  })));
  const identity: SnapshotMcpOperation = {
    alias: "lookup_reference", server: "reference", operation: "lookup",
    endpoint: "https://fixture.invalid/mcp", transport: "http", signIn: "agent",
    binding: digest("managed binding"), policy: digest("allowed read policy"), effect: "read", schema,
  };
  const historical: SnapshotMcpOperation = { ...identity, alias: "lookup_archive", operation: "archive" };
  const state = {
    scope: "authority_fixture",
    catalog: [identity, historical],
    receipt: "revision_first",
    revokeAfterCall: false,
    denyDispatch: false,
    denyResult: false,
    denyAsk: false,
    denyCodePhase: undefined as "invoke" | "disclose" | undefined,
    denyCodeAtGateway: false,
    denyModelInvoke: false,
    denyShapedDisclosure: false,
    revokeAtHook: undefined as "shape" | "fill" | undefined,
    askEffect: "write" as "write" | "unknown",
    authorized: true,
    availableLayer: true,
    gatewayAvailable: true,
  };
  const code: CodeToolInstallation = {
    toolchain, policy,
    callableTools: ["lookup_reference", "lookup_archive", "read_file", "ask_label"],
    limits: { cpuMs: 20, memoryBytes: 1_048_576, outputBytes: 4096 },
    assertCurrent: ({ snapshot, sessionId }) => {
      expect([2, 3]).toContain(snapshot.format);
      expect(sessionId).toBe("fixture");
    },
    authorize: (_scope, use) => {
      codeUses.push(use);
      if (use.route === "model" && use.tool === "lookup_reference") {
        if (use.phase === "invoke" && state.denyModelInvoke) return false;
        if (use.phase === "disclose" && state.denyShapedDisclosure &&
            JSON.stringify(use.value) === JSON.stringify({ label: "shaped fixture" })) return false;
      }
      return use.route !== "code" || use.tool !== "lookup_reference" || use.phase !== state.denyCodePhase;
    },
    classify: (_scope, name) => name === "ask_label" ? state.askEffect : "read",
    mode: () => "live",
    loadArtifacts: (files) => Object.hasOwn(files, brokerFile) ? { [brokerFile]: "export function broker() {}" } : {},
    compileSchema: () => (value) => z.strictObject({}).safeParse(value).success,
    format3: { toolchain },
    runner: {
      async runFormat3() { throw new Error("Unexpected fixture format 3 code tool invocation."); },
      run: async (_bundle, _entry, _input, io) => {
        const result = [];
        for (const name of brokerCalls) {
          const args = name === "read_file" ? { path: file } : name === "ask_label" ? {} : { id: "sample" };
          const value = await io.callTool(name, args);
          brokerResults.push(value);
          if (value.status !== "ok") return { status: "fallback", reason: "tool_denied" };
          result.push(value.value);
        }
        return { status: "ok", value: result };
      },
    },
  };
  const gateway: typeof fetch = async (url, init) => {
    expect(String(url)).toBe(identity.endpoint);
    const headers = new Headers(init?.headers);
    expect(headers.get("x-little-mcp-server")).toBe(identity.server);
    const managed = { "x-little-mcp-gateway": "1" };
    if (headers.get("x-little-mcp-preflight") === "1")
      return new Response(null, state.gatewayAvailable ? { headers: managed } : { status: 404 });
    const msg = JSON.parse(String(init?.body));
    if (msg.method === "notifications/initialized") return new Response(null, { status: 202, headers: managed });
    if (msg.method === "initialize") {
      if (state.denyCodeAtGateway) state.denyCodePhase = "invoke";
      return Response.json({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "0" } },
      }, { headers: managed });
    }
    if (msg.method !== "tools/call" || msg.params.name !== identity.operation)
      throw new Error("Unexpected synthetic MCP request.");
    calls.push(msg.params.name);
    if (state.revokeAfterCall) state.authorized = false;
    return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "fixture MCP result" }] } }, { headers: managed });
  };
  const makeRegistry = (replacement = false, workflowStepLimit?: number) => createHarnessSnapshotRegistry({
    runtime: build,
    ...(replacement ? { stepPolicy: "explicit" as const } : {}),
    ...(workflowStepLimit === undefined ? {} : { workflowStepLimit }),
    ...(ownerMaxSteps === undefined ? {} : { turnLimits: { maxSteps: ownerMaxSteps } }),
    ...(format === 2 ? { code } : {}),
    ...(hookProfile ? { assertCurrent: (snapshot) => { expect([2, 3]).toContain(snapshot.format); } } : {}),
    tools: {
      ask_label: { tool: ask, implementationHash: build, effect: "write" },
      ordinary: { tool: ordinary, implementationHash: build, effect: "read" },
    },
    envelope: {
      allowedTools: ["ask_label", "ordinary", "lookup_reference", "lookup_archive", "list_files", "read_file", "search_files"],
      defaultTools: ["ask_label", "ordinary", "lookup_reference", "lookup_archive", "list_files", "read_file", "search_files"],
    },
    capabilities: {
      installation: digest(replacement ? "replacement fixture installation" : "fixture installation"),
      authorize: (context, use) => {
        expect(context.sessionId).toBe("fixture");
        expect(context.snapshot.format).toBe(hookProfile && context.snapshot.format === 3 ? 3 : format);
        uses.push(use);
        if (!state.authorized ||
            (use.kind === "mcp" && ((state.denyDispatch && use.phase === "dispatch") || (state.denyResult && use.phase === "result"))) ||
            (state.denyAsk && use.kind === "human-input" && use.phase === "request")) return false;
        return state.scope;
      },
      mcp: {
        operations: [identity, historical].map(identity => ({ identity, description: "Read reference", inputSchema, outputSchema })),
        currentCatalog: async () => state.catalog,
        gatewayFetch: async (_context, operation) => {
          expect(operation).toEqual(identity);
          return gateway;
        },
      },
      memory: {
        policy: digest("read-only attached fixture"), layers: [layer],
        load: async (_context, turnId) => {
          loads.push(turnId);
          return state.availableLayer ? [{
            id: layer.id, harnessDir: layer.harnessDir, receipt: state.receipt,
            files: { "guide.md": "Fixture memory bytes." }, index: ["guide.md"],
          }] : [];
        },
      },
      humanInput: { policy: digest("fixture question policy"), options: humanInput, tools: ["ask_label"] },
    },
  });
  const registry = await makeRegistry();
  const request = {
    system: "Use the fixture.", files: {},
    tools: {
      lookup_archive: { enabled: false }, ordinary: { enabled: false },
      ...(hookProfile ? { ask_label: { enabled: false } } : {}),
    },
  };
  const codeRequest = {
    ...request, harnessFormat: 2,
    code: {
      files: brokerCalls.length ? { [brokerFile]: "export function broker() {}" } : {},
      tools: brokerCalls.length ? [{
        name: "broker", description: "Read fixture sources.", file: brokerFile, export: "broker",
        inputSchema: { type: "object", additionalProperties: false }, calls: brokerCalls,
        hides: brokerCalls.filter(name => name === "lookup_reference"),
      }] : [],
      shapers: [], outputs: [] as const,
    },
  };
  const context = { model, ...registry.capabilityPins! };
  const snapshot = format === 2
    ? await legacyCodeToolSnapshot(registry, context, codeRequest)
    : await registry.snapshot(registry.admit({ ...request, harnessFormat: 1 }).content, context);
  const harnessFor = (selectedModel = model, installedRegistry = registry, codeHooks?: HarnessCodeHooks, toolBudget?: number) => createHarness({
    host: localHost({ dataDir: dir, sandbox: "in-process" }), model: selectedModel,
    tools: { ask_label: ask, ordinary }, executionRegistry: installedRegistry, humanInput, runtime: { bash: false },
    ...(codeHooks === undefined ? {} : { codeHooks }),
    ...(toolBudget === undefined ? {} : { workflowBudgets: { maxToolCallsPerTurn: toolBudget } }),
  });
  const hookModules = { "review.ts": "export const shape = () => null; export const fill = () => null;" };
  const makeHooks = () => createHarnessCodeHooks(registry, {
    toolchain, format3Toolchain: toolchain, policy, limits: code.limits,
    compileSchema: () => value => z.strictObject({ label: z.string() }).safeParse(value).success,
    runner: {
      async run(_bundle, { export: entry }, input, io) {
        hookUses.push({ entry, input });
        expect(await io.callTool("lookup_reference", { id: "sample" })).toEqual({ status: "error", reason: "denied" });
        if (entry === state.revokeAtHook) state.scope = "changed_authority";
        return { status: "ok", value: entry === "shape"
          ? { label: "shaped fixture" }
          : { output: "reference", value: { label: "filled fixture" } } };
      },
    },
    declaredOutputs: {
      reference: { name: "reference", kind: "card", schema: { type: "object", properties: { label: { type: "string" } } } },
    },
    tools: {
      lookup_reference: { required: true, projectResult: () => ({ label: "projected fixture" }), authorizeResult: value => value },
    },
    reply: { requireTyped: true, projectDraft: draft => draft, authorizeChat: () => undefined, authorizeOutput: () => true },
    loadModules: () => hookModules,
    assertCurrent: (snapshot, sessionId) => {
      expect([2, 3]).toContain(snapshot.format);
      expect(sessionId).toBe("fixture");
    },
  });
  return { calls, uses, codeUses, hookUses, brokerResults, delivered, loads, seen, state, snapshot, codeRequest,
    registry, makeRegistry, harnessFor, makeHooks, hookModules, context,
  };
}

function names(input: ProviderInput) {
  return (input.tools ?? []).flatMap(tool => tool.type === "function" ? [tool.name] : []);
}

it.each([false, true])("applies a lower host step limit to format 1 with a natural answer: %s", answer =>
  withTempDir(async dir => {
    const lookup = { toolName: "lookup_reference", input: { id: "sample" } };
    const f = await fixture(dir, [lookup, answer ? { text: "Final answer" } : lookup], 1, [], false, 4);
    const harness = f.harnessFor();
    harness.config.host.snapshotSettingsStepLimit = 2;
    const installed = structuredClone(f.snapshot);
    const result = streamHarness({ harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: f.snapshot });
    const outcome = await result.finished;
    expect(outcome.status).toBe("completed");
    if (answer) {
      expect(await result.text).toBe("Final answer");
      expect(outcome).not.toHaveProperty("snapshotSettingsStepLimit");
    } else {
      expect(outcome).toMatchObject({ stopReason: "stop-condition", snapshotSettingsStepLimit: 2 });
    }
    expect(f.seen).toHaveLength(2);
    expect(f.calls).toHaveLength(answer ? 1 : 2);
    expect(f.snapshot).toEqual(installed);
    expect((await (await f.makeRegistry()).verify(installed, f.context.model)).snapshot).toEqual(installed);
    expect(f.registry.ownerLimits.maxSteps).toBe(4);
  }));

it("keeps the hard step failure at equality", () =>
  withTempDir(async dir => {
    const lookup = { toolName: "lookup_reference", input: { id: "sample" } };
    const f = await fixture(dir, [lookup, lookup, lookup, lookup], 1, [], false, 4);
    const harness = f.harnessFor();
    harness.config.host.snapshotSettingsStepLimit = 4;
    const result = streamHarness({ harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: f.snapshot });
    await expect(result.finished).rejects.toMatchObject({ name: "StepLimitExceeded" });
    expect(f.seen).toHaveLength(4);
  }));

it("serves the same explicit installation through Format 1 and Format 2", () =>
  withTempDir(async dir => {
    const lookup = { toolName: "lookup_reference", input: { id: "sample" } };
    const steps = [...Array.from({ length: 21 }, () => lookup), { text: "Finished" }];
    const f = await fixture(dir, steps, 2);
    const registry = await f.makeRegistry(true);
    const firstSeen: ProviderInput[] = [];
    const firstModel = modelFor([{ text: "Baseline" }], firstSeen);
    const baseline = registry.admit({ harnessFormat: 1, system: "Use the fixture.", files: {}, tools: {
      ordinary: { enabled: false }, lookup_archive: { enabled: false },
    } }).content;
    const first = await registry.snapshot(baseline, { model: firstModel, ...registry.capabilityPins! });
    // The Format 2 fixture's capability authority is scoped to its format. Check the
    // same installed registry and policy with the baseline content before code runs.
    await expect(registry.verify(first, firstModel)).resolves.toMatchObject({ snapshot: { format: 1 } });
    const code = await legacyCodeToolSnapshot(registry, { ...f.context, ...registry.capabilityPins! }, f.codeRequest);
    expect(first.pins.runtime).toBe(code.pins.runtime);
    expect(registry.ownerLimits.maxSteps).toBeUndefined();
    const result = streamHarness({ harness: f.harnessFor(f.context.model, registry), session: "fixture",
      prompt: "Read the fixture.", executionSnapshot: code });
    expect(await result.text).toBe("Finished");
    expect((await result.finished).status).toBe("completed");
    expect(f.seen).toHaveLength(22);
  }));

it.each(["generate", "stream"] as const)("keeps the Format 2 authored ceiling in %s", mode =>
  withTempDir(async dir => {
    const lookup = { toolName: "lookup_reference", input: { id: "sample" } };
    const f = await fixture(dir, [lookup, lookup, lookup, { text: "Finished" }], 2);
    const registry = await f.makeRegistry(true, 3);
    const code = await legacyCodeToolSnapshot(registry, { ...f.context, ...registry.capabilityPins! }, f.codeRequest);
    const input = { harness: f.harnessFor(f.context.model, registry), session: "fixture",
      prompt: "Read the fixture.", executionSnapshot: code };
    const result = mode === "generate" ? generateHarness(input) : streamHarness(input).finished;
    await expect(result).resolves.toMatchObject({ status: "completed", stopReason: "step-limit" });
    expect(f.seen).toHaveLength(3);
  }));

describe.each(["generate", "stream"] as const)("explicit Format 2 limits in %s", mode => {
  it.each([
    { settings: 2, toolBudget: undefined, answer: false, expectedSteps: 2, expectedCalls: 2 },
    { settings: 2, toolBudget: undefined, answer: true, expectedSteps: 2, expectedCalls: 1 },
    { settings: undefined, toolBudget: 1, answer: false, expectedSteps: 3, expectedCalls: 1 },
    { settings: undefined, toolBudget: 1, answer: true, expectedSteps: 3, expectedCalls: 1 },
  ])("settles with Settings $settings, tool budget $toolBudget and final answer $answer", options =>
    withTempDir(async dir => {
      const lookup = { toolName: "lookup_reference", input: { id: "sample" } };
      const steps = Array.from({ length: options.expectedSteps }, (_, i) =>
        options.answer && i === options.expectedSteps - 1 ? { text: "Final answer" } : lookup);
      const f = await fixture(dir, steps, 2);
      const registry = await f.makeRegistry(true);
      const snapshot = await legacyCodeToolSnapshot(registry, { ...f.context, ...registry.capabilityPins! }, f.codeRequest);
      const harness = f.harnessFor(f.context.model, registry, undefined, options.toolBudget);
      if (options.settings !== undefined) harness.config.host.snapshotSettingsStepLimit = options.settings;
      const input = { harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: snapshot };
      const output = mode === "generate" ? await generateHarness(input) : await streamHarness(input).finished;
      expect(output).toMatchObject({ status: "completed" });
      expect(f.seen).toHaveLength(options.expectedSteps);
      expect(f.calls).toHaveLength(options.expectedCalls);
      if (options.answer || options.settings === undefined) expect(output).not.toHaveProperty("snapshotSettingsStepLimit");
      else expect(output).toHaveProperty("snapshotSettingsStepLimit", options.settings);
      if (options.answer || options.toolBudget === undefined) expect(output).not.toHaveProperty("snapshotToolCallLimit");
      else expect(output).toHaveProperty("snapshotToolCallLimit", options.toolBudget);
    }));
});

const routes = [
  [1, "generate"], [1, "stream"], [2, "generate"], [2, "stream"],
] as const;

describe.each(routes)("format %s snapshot capabilities with %s", (format, mode) => {
  function run(f: Awaited<ReturnType<typeof fixture>>, snapshot = f.snapshot) {
    const options = { harness: f.harnessFor(), session: "fixture", prompt: "Read the fixture.", executionSnapshot: snapshot };
    return mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
  }

  it("exposes only installed reads, mounts and reads memory, and leaves the file unchanged", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, [
        { toolName: "lookup_reference", input: { id: "sample" } },
        { toolName: "list_files", input: {} },
        { toolName: "read_file", input: { path: file } },
        { text: "Done" },
      ], format);
      const result = await run(f);
      expect(result.status).toBe("completed");
      expect(f.calls).toEqual(["lookup"]);
      expect(f.loads).toHaveLength(1);
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "mcp", phase: "dispatch", args: { id: "sample" }, operation: expect.objectContaining({ operation: "lookup" }) }));
      for (const input of f.seen) {
        expect(names(input).sort()).toEqual(["ask_label", "list_files", "load_skill", "lookup_reference", "read_file", "search_files"]);
      }
      expect(JSON.stringify(f.seen)).toContain("fixture MCP result");
      expect(JSON.stringify(f.seen)).toContain("guide.md");
      expect(JSON.stringify(f.seen)).toContain("Fixture memory bytes.");
      expect(result).toMatchObject({ persistence: { status: "not-configured" } });
      await expect(result.session.files.read(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.stringify(f.snapshot)).not.toMatch(/Fixture memory bytes|revision_first|authority_fixture/);
    }));

  it("refuses changed and missing pins, catalog drift and a missing layer before the model", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, [], format);
      await expect(run(f, { ...f.snapshot, pins: { ...f.snapshot.pins, memorySnapshot: digest("other") } } as typeof f.snapshot)).rejects.toThrow(/pin/i);
      const { toolState: _removed, ...pins } = f.snapshot.pins;
      await expect(run(f, { ...f.snapshot, pins } as typeof f.snapshot)).rejects.toThrow();
      const original = f.state.catalog;
      f.state.catalog = [original[0]!];
      await expect(run(f)).rejects.toThrow(/catalog/i);
      expect(f.loads).toEqual([]);
      f.state.catalog = original;
      f.state.gatewayAvailable = false;
      await expect(run(f)).rejects.toThrow(/gateway/i);
      expect(f.loads).toEqual([]);
      f.state.gatewayAvailable = true;
      f.state.availableLayer = false;
      await expect(run(f)).rejects.toThrow(/memory catalog/i);
      expect(f.seen).toEqual([]);
      expect(f.calls).toEqual([]);
    }));

  it("checks the named operation at dispatch and rechecks entitlement before disclosure", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, [
        { toolName: "lookup_reference", input: { id: "sample" } },
        { text: "First result was refused." },
        { toolName: "lookup_reference", input: { id: "sample" } },
      ], format);
      f.state.denyDispatch = true;
      await run(f);
      expect(f.calls).toEqual([]);
      expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
      f.state.denyDispatch = false;
      f.state.revokeAfterCall = true;
      await expect(run(f)).rejects.toThrow();
      expect(f.calls).toEqual(["lookup"]);
      expect(f.seen).toHaveLength(3);
      expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
    }));

  it.each(["same view", "changed authority", "changed revision"] as const)(
    "checks the effective human-input catalog and %s across cold continuation", scenario =>
    withTempDir(async dir => {
      const f = await fixture(dir, [{ toolName: "ask_label", input: {} }], format);
      const harness = f.harnessFor();
      if (format === 1 && mode === "stream") harness.config.host.snapshotSettingsStepLimit = 1;
      const options = { harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: f.snapshot };
      const parked = mode === "generate" ? await generateHarness(options) : await streamHarness(options).finished;
      if (parked.status !== "parked") throw new Error("The fixture did not park at the step boundary.");
      expect(parked).not.toHaveProperty("snapshotSettingsStepLimit");
      const decision = { services: harness.config.host.durable, session: parked.session, continuationId: parked.continuationId };
      const recorded = await parkedTurnDecision(decision);
      expect(recorded.pin).toMatchObject({ harnessSnapshot: f.snapshot });
      expect(recorded.snapshotReceipts).toBeDefined();
      if (format === 1 && mode === "stream") {
        const replacement = await f.makeRegistry(true);
        const newSnapshot = await replacement.snapshot(f.snapshot.content, { model: f.context.model, ...replacement.capabilityPins! });
        expect(newSnapshot.executionHash).not.toBe(f.snapshot.executionHash);
        expect(newSnapshot.pins.runtime).not.toBe(f.snapshot.pins.runtime);
        await expect(replacement.verify(f.snapshot, f.context.model)).rejects.toThrow(/pin/i);
      }
      const request = (await listInputRequests({ harness: f.harnessFor() }))[0]!;
      expect(request.question).toBe("Which fixture label should we use?");
      expect(f.delivered).toEqual([request.question]);
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "human-input", phase: "deliver" }));
      await answerInputRequest({ harness: f.harnessFor(), sessionId: "fixture", requestId: request.requestId, answer: { text: "Blue" } });
      const seen: ProviderInput[] = [];
      const cold = f.harnessFor(modelFor([{ text: "Continued" }], seen), await f.makeRegistry());
      if (scenario !== "same view") {
        if (scenario === "changed authority") f.state.scope = "different_authority";
        else f.state.receipt = "revision_changed";
        const held = await resumeParked({ harness: cold, retryDelayMs: 0 });
        expect(held.failed[0]?.error).toMatchObject({
          message: expect.stringMatching(scenario === "changed authority" ? /scope changed/ : /parked memory view/),
        });
        expect(seen).toEqual([]);
        expect(await parkedTurnDecision(decision)).toEqual(recorded);
        return;
      }
      const continued = await resumeParked({ harness: cold, retryDelayMs: 0 });
      expect(continued.failed).toEqual([]);
      expect(continued.resumed[0]?.result).toMatchObject({ status: "completed", text: "Continued" });
      expect(await parkedTurnDecision(decision)).toEqual(recorded);
      expect(JSON.stringify(seen)).toContain("Blue");
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "human-input", phase: "answer" }));
      expect(names(seen[0]!)).not.toContain("await_tasks");
      expect(names(seen[0]!)).not.toContain("ask_person");
      expect(names(seen[0]!)).not.toContain("lookup_archive");
      expect(f.calls).toEqual([]);
    }));

  it("retains the legacy no-snapshot catalog and makes no installed capability loads", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, [{ text: "Legacy" }], format);
      const options = { harness: f.harnessFor(), session: "fixture", prompt: "Use the existing route." };
      const result = mode === "generate" ? await generateHarness(options) : await streamHarness(options).finished;
      expect(result.status).toBe("completed");
      expect(names(f.seen[0]!)).toContain("ordinary");
      expect(names(f.seen[0]!)).toContain("await_tasks");
      expect(names(f.seen[0]!)).not.toContain("lookup_reference");
      expect(f.calls).toEqual([]);
      expect(f.loads).toEqual([]);
      expect(f.uses).toEqual([]);
    }));

  it("checks the human-input request grant before recording or delivering a question", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, [{ toolName: "ask_label", input: {} }, { text: "Done" }], format);
      f.state.denyAsk = true;
      expect((await run(f)).status).toBe("completed");
      expect(await listInputRequests({ harness: f.harnessFor() })).toEqual([]);
      expect(f.delivered).toEqual([]);
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "human-input", phase: "request" }));
    }));

  if (format === 2) {
    it("routes a hidden pinned MCP read and an attached memory read through the code broker", () =>
      withTempDir(async dir => {
        const f = await fixture(dir, [{ toolName: "broker", input: {} }, { text: "Done" }], format, ["lookup_reference", "read_file"]);
        expect((await run(f)).status).toBe("completed");
        expect(f.calls).toEqual(["lookup"]);
        expect(f.brokerResults.map(result => result.status)).toEqual(["ok", "ok"]);
        expect(names(f.seen[0]!)).not.toContain("lookup_reference");
        expect(JSON.stringify(f.seen[1])).toContain("fixture MCP result");
        expect(JSON.stringify(f.seen[1])).toContain("Fixture memory bytes.");
        expect(f.codeUses).toContainEqual(expect.objectContaining({ route: "code", tool: "lookup_reference", phase: "invoke" }));
        expect(f.codeUses).toContainEqual(expect.objectContaining({ route: "code", tool: "read_file", phase: "disclose" }));
        await expect(f.registry.admitCode({
          ...f.codeRequest, harnessFormat: 3, code: { ...f.codeRequest.code, tools: [{ ...f.codeRequest.code.tools[0], calls: ["ordinary"], hides: [] }] },
        })).rejects.toThrow(/owner grant/);
      }));

    it.each([
      ["the code invocation grant", { denyCodePhase: "invoke" }, []],
      ["the named MCP dispatch grant", { denyDispatch: true }, []],
      ["the code grant during gateway setup", { denyCodeAtGateway: true }, []],
      ["the named MCP result grant", { denyResult: true }, ["lookup"]],
      ["the code disclosure grant", { denyCodePhase: "disclose" }, ["lookup"]],
    ] as const)("checks %s before handing a result to the broker", (_label, state, expectedCalls) =>
      withTempDir(async dir => {
        const f = await fixture(dir, [{ toolName: "broker", input: {} }, { text: "Done" }], format, ["lookup_reference"]);
        Object.assign(f.state, state);
        expect((await run(f)).status).toBe("completed");
        expect(f.calls).toEqual(expectedCalls);
        expect(f.brokerResults).toEqual([{ status: "error", reason: "denied" }]);
        expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
      }));

    it("keeps a broker call to an installed human-input tool outside the continuation path", () =>
      withTempDir(async dir => {
        const f = await fixture(dir, [{ toolName: "broker", input: {} }, { text: "Done" }], format, ["ask_label"]);
        expect((await run(f)).status).toBe("completed");
        expect(f.brokerResults).toEqual([{ status: "error", reason: "denied" }]);
        expect(f.delivered).toEqual([]);
        expect(f.uses).not.toContainEqual(expect.objectContaining({ kind: "human-input", phase: "request" }));
      }));

    it("requires a verified effect for the model call to an installed human-input tool", () =>
      withTempDir(async dir => {
        const f = await fixture(dir, [{ toolName: "ask_label", input: {} }, { text: "Done" }], format);
        f.state.askEffect = "unknown";
        expect((await run(f)).status).toBe("completed");
        expect(f.delivered).toEqual([]);
        expect(f.uses).not.toContainEqual(expect.objectContaining({ kind: "human-input", phase: "request" }));
      }));
  }
});

describe.each(["generate", "stream"] as const)("inline pinned flow with %s", (mode) => {
  it.each(["allowed", "denied", "revoked"] as const)("uses the existing managed read bindings when %s", scenario =>
    withTempDir(async dir => {
      const { sampleFlow, samplePins } = await import(new URL("../../docs/code-flow.example.mts", import.meta.url).href) as {
        sampleFlow(): PinnedCodeFlow;
        samplePins(content: PinnedCodeFlow["snapshot"]["content"], modules: PinnedCodeFlow["bundle"]["modules"],
          policy: PinnedCodeFlow["policy"]): Pick<PinnedCodeFlow, "snapshot" | "bundle">;
      };
      const f = await fixture(dir, [], 2, [], true);
      const base = sampleFlow();
      const readTools = ["lookup_reference", "read_file"];
      const models = { reference: "fixture-reference-v1" };
      const policy = {
        ...base.policy, capabilityPolicyHash: f.registry.codeHookToolPolicyHash!,
        flow: { ...base.policy.flow, models, readTools },
      };
      const content: PinnedCodeFlow["snapshot"]["content"] = {
        ...f.snapshot.content, harnessFormat: 2,
        code: {
          ...base.snapshot.content.code,
          flow: { agents: {}, steps: [
            { kind: "model", model: "reference", prompt: "Read the fixtures.", tools: readTools },
            ...base.snapshot.content.code.flow!.steps,
          ] },
        },
      };
      const pinned = samplePins(content, base.bundle.modules, policy);
      const sessionId = "fixture";
      const verified = await f.registry.verifyCode(f.snapshot, f.context.model, sessionId);
      const { executionHash: _executionHash, warnings, ...identity } = {
        ...verified.snapshot, content, pins: { ...verified.snapshot.pins, code: pinned.snapshot.pins.code },
      };
      const snapshot = { ...identity, format: 2 as const, executionHash: digest(identity), warnings };
      const scope = { ...base.scope, binding: f.state.scope };
      const installed = f.harnessFor().config;
      // The synthetic flow host delegates reads to the existing managed SDK tool adapters.
      let catalog: Awaited<ReturnType<typeof f.registry.codeTools>> | undefined;
      let codeRuns = 0;
      const admission: PinnedCodeFlow = {
        ...base, ...pinned, snapshot, policy, scope,
        host: {
          ...base.host,
          async authorize(request) {
            expect(request.executionHash).toBe(snapshot.executionHash);
            expect(request.scope).toEqual(scope);
            expect(request.caller).toMatchObject({ sessionId, turnId: expect.any(String) });
            return f.state.authorized ? { ...scope, models, tools: scenario === "denied" ? ["read_file"] : readTools } : undefined;
          },
          async generate({ tools, readTool, assertCurrent }) {
            expect(tools).toEqual(readTools);
            await assertCurrent();
            return {
              reference: await readTool("lookup_reference", { id: "sample" }),
              memory: await readTool("read_file", { path: file }),
            };
          },
          async readTool({ name, input, assertCurrent, signal }) {
            await assertCurrent();
            if (!catalog) {
              const binding = f.registry.prepareCapabilities({ snapshot: verified.snapshot, sessionId, signal, extraBody: undefined }, installed.humanInput, undefined)!;
              await binding.admit();
              await binding.mountMemory("flow-fixture", async () => {});
              catalog = await f.registry.codeTools(verified, async () => {}, installed.tools, () => undefined, undefined, binding);
            }
            await catalog.checkCatalog();
            const value = await catalog.tools[name]!.execute!(input, { toolCallId: name, messages: [], context: undefined, abortSignal: signal });
            await assertCurrent();
            return value as Awaited<ReturnType<NonNullable<PinnedCodeFlow["host"]["readTool"]>>>;
          },
        },
        runner: {
          async run(_bundle, _entry, input, io) {
            codeRuns++;
            expect(JSON.stringify(input)).toContain("fixture MCP result");
            expect(JSON.stringify(input)).toContain("Fixture memory bytes.");
            expect(await io.callTool("lookup_reference", { id: "sample" })).toEqual({ status: "error", reason: "denied" });
            return { status: "ok", value: { text: "Inline fixture reply." } };
          },
        },
      };
      f.state.revokeAfterCall = scenario === "revoked";
      const harness = createHarness({ host: installed.host, model: f.context.model, runtime: { bash: false } });
      const options = { harness, session: sessionId, prompt: "Use the pinned fixture.", codeFlow: { admission, input: {} } };
      const stream = mode === "stream" ? streamHarness(options) : undefined;
      const result = stream?.text ?? generateHarness(options);
      try {
        if (scenario === "allowed") {
          const [reply] = await Promise.all([result, stream?.finished]);
          expect(typeof reply === "string" ? reply : reply.status === "completed" && reply.text).toBe("Inline fixture reply.");
          expect(f.codeUses).toContainEqual(expect.objectContaining({ tool: "read_file", phase: "disclose" }));
        } else await expect(result).rejects.toThrow(/pinned code flow refused/i);
      } finally {
        await stream?.finished.catch(() => {});
      }
      expect(f.calls).toEqual(scenario === "denied" ? [] : ["lookup"]);
      expect(codeRuns).toBe(scenario === "allowed" ? 1 : 0);
      expect(f.seen).toEqual([]);
    }));
});

describe.each(["generate", "stream"] as const)("managed code hooks with %s", (mode) => {
  async function hookFixture(dir: string) {
    const f = await fixture(dir, [
      { toolName: "lookup_reference", input: { id: "sample" } },
      { toolName: "read_file", input: { path: file } },
      { text: "Fixture draft" },
    ], 2, [], true);
    const codeHooks = f.makeHooks();
    const content: Parameters<HarnessCodeHooks["snapshot"]>[0] = {
      ...f.snapshot.content, harnessFormat: 3,
      code: {
        files: f.hookModules, tools: [],
        shapers: [{ tool: "lookup_reference", file: "review.ts", export: "shape" }],
        outputs: [{ file: "review.ts", export: "fill", outputs: ["reference"] }],
      },
    };
    const snapshot = await codeHooks.snapshot(content, f.context, f.hookModules);
    const harness = f.harnessFor(undefined, undefined, codeHooks);
    return { ...f, codeHooks, content, snapshot, harness, events: [] as HarnessEvent[] };
  }

  function run(f: Awaited<ReturnType<typeof hookFixture>>, snapshot = f.snapshot) {
    const options = {
      harness: f.harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: snapshot,
      onEvent: (event: HarnessEvent) => { f.events.push(event); },
    };
    return mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
  }

  it("shapes an installed MCP result and fills the approved output after reading attached memory", () =>
    withTempDir(async dir => {
      const f = await hookFixture(dir);
      expect(await run(f)).toMatchObject({ status: "completed", declaredOutput: {
        name: "reference", kind: "card", value: { label: "filled fixture" },
      } });
      expect(f.calls).toEqual(["lookup"]);
      expect(f.loads).toHaveLength(1);
      expect(f.hookUses).toEqual([
        { entry: "shape", input: { tool: "lookup_reference", result: { label: "projected fixture" } } },
        { entry: "fill", input: { draftReply: { text: "Fixture draft" } } },
      ]);
      expect(names(f.seen[0]!).sort()).toEqual(["list_files", "load_skill", "lookup_reference", "read_file", "search_files"]);
      expect(JSON.stringify(f.seen[1])).toContain("shaped fixture");
      expect(JSON.stringify(f.seen[2])).toContain("Fixture memory bytes.");
      expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
      expect(f.codeUses).toContainEqual(expect.objectContaining({ route: "model", phase: "disclose", tool: "lookup_reference", value: { label: "shaped fixture" } }));
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "mcp", phase: "result", args: { id: "sample" } }));
    }));

  it("requires the installed managed pins before dispatch", () =>
    withTempDir(async dir => {
      const f = await hookFixture(dir);
      const { executionHash: _executionHash, warnings, ...identity } = f.snapshot;
      const changed = { ...identity, pins: { ...identity.pins, memorySnapshot: digest("other managed installation") } };
      await expect(run(f, { ...changed, warnings, executionHash: digest(changed) })).rejects.toThrow(/capability pins/);
      expect(f.seen).toEqual([]);
      expect(f.uses).toEqual([]);
    }));

  it.each([
    ["the code-tool invocation grant", { denyModelInvoke: true }, [], ["fill"]],
    ["the managed MCP result grant", { denyResult: true }, ["lookup"], ["fill"]],
    ["the shaped disclosure grant", { denyShapedDisclosure: true }, ["lookup"], ["shape", "fill"]],
  ] as const)("honors %s and withholds the denied result", (_label, state, calls, hooks) =>
    withTempDir(async dir => {
      const f = await hookFixture(dir);
      Object.assign(f.state, state);
      expect(await run(f)).toMatchObject({ status: "completed" });
      expect(f.calls).toEqual(calls);
      expect(f.hookUses.map(use => use.entry)).toEqual(hooks);
      expect(JSON.stringify(f.seen)).not.toMatch(/fixture MCP result|shaped fixture/);
    }));

  it.each(["shape", "fill"] as const)("refuses delivery when managed scope changes during %s", entry =>
    withTempDir(async dir => {
      const f = await hookFixture(dir);
      f.state.revokeAtHook = entry;
      await expect(run(f)).rejects.toThrow(/refused delivery/);
      expect(f.hookUses.at(-1)?.entry).toBe(entry);
      expect(f.events).toContainEqual(expect.objectContaining({
        type: "harness.snapshot.hook",
        metadata: expect.objectContaining({ fallback: {
          surface: entry === "shape" ? "afterToolResult" : "beforeReply", path: "fail_closed", reason: "authorization_lost",
        } }),
      }));
      if (entry === "shape") expect(JSON.stringify(f.seen)).not.toContain("shaped fixture");
    }));

  it("rejects human-input write tools before model dispatch", () =>
    withTempDir(async dir => {
      const f = await hookFixture(dir);
      const ask = f.registry.admit({ harnessFormat: 1, files: {} }).content.tools.ask_label!;
      const snapshot = await f.codeHooks.snapshot({
        ...f.content, tools: { ...f.content.tools, ask_label: ask },
      }, f.context, f.hookModules);
      await expect(run(f, snapshot)).rejects.toThrow(/read-only effect/);
      expect(f.seen).toEqual([]);
      expect(f.delivered).toEqual([]);
    }));
});
