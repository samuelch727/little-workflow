import { asSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { digest } from "../harness-contract-v1/harness.js";
import { answerInputRequest, listInputRequests } from "../human-input/answers.js";
import type { HumanInputAsk } from "../human-input/types.js";
import {
  createHarness, createHarnessCodeHooks, createHarnessSnapshotRegistry, generateHarness, streamHarness,
  type CodeToolInstallation, type HarnessCodeHooks, type HarnessEvent, type PinnedCodeFlow,
} from "../index.js";
import { localHost } from "../local-host/index.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import type { CodeToolCallResult } from "../reviewer-code-contract.js";
import type { SnapshotCapabilityUse, SnapshotMcpOperation } from "../snapshot-capabilities.js";
import { legacyCodeToolSnapshot } from "../test/legacy-code-tool-snapshot.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessMemoryOptions, HarnessSession } from "../types.js";
import { codeToolAccess } from "./code-tools.js";
import { parkedTurnDecision } from "./parked-turns.js";
import { resumeParked } from "./resume-parked.js";
import { prepareSnapshotTurn, startCodeSnapshotRun } from "./snapshot-turn.js";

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
  ownerMaxSteps?: number, turnAttachment = false, nativeWriters = false, checkReviewerWrites = false) {
  const seen: ProviderInput[] = [];
  const model = modelFor(steps, seen);
  const calls: string[] = [];
  const uses: SnapshotCapabilityUse[] = [];
  const questions: (readonly SnapshotCapabilityUse[])[] = [];
  const codeUses: Parameters<CodeToolInstallation["authorize"]>[1][] = [];
  const hookUses: { entry: string; input: unknown }[] = [];
  const brokerResults: CodeToolCallResult[] = [];
  const childResults: CodeToolCallResult[] = [];
  const reviewerRead: { name: string; args: Record<string, string> } = brokerCalls.includes("read_file")
    ? { name: "read_file", args: { path: file } }
    : { name: "lookup_reference", args: { id: "sample" } };
  const attachedStores: Parameters<NonNullable<NonNullable<HarnessMemoryOptions["backend"]>["store"]>>[0][] = [];
  let attachedContents: string | Uint8Array = "Fixture memory bytes.";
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
  const nativeWrite = vi.fn(async () => ({ written: true }));
  const nativeWriter = tool({ inputSchema: z.strictObject({}), execute: nativeWrite });
  const nativeWriterTools: Record<string, typeof nativeWriter> = nativeWriters
    ? { write_file: nativeWriter, update_inventory: nativeWriter } : {};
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
    codeMode: "live" as "live" | "replay" | "shadow" | "workshop",
    catalog: [identity, historical],
    receipt: "revision_first",
    revokeAfterCall: false,
    revokedFrom: Infinity,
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
    classify: (_scope, name) => name === "ask_label" ? state.askEffect
      : name === "write_file" || name === "delete_file" || name === "update_inventory" ? "write" : "read",
    mode: () => state.codeMode,
    loadArtifacts: (files) => Object.hasOwn(files, brokerFile) ? { [brokerFile]: "export function broker() {}" } : {},
    compileSchema: () => (value) => z.strictObject({}).safeParse(value).success,
    format3: {
      toolchain,
      ...(checkReviewerWrites ? { agents: { open: async () => ({
        async dispatch(operation, io) {
          if (operation.kind === "callTool") return io!.callTool(operation.name, operation.args);
          if (operation.kind === "tool_refused") return null;
          expect(operation.kind).toBe("run");
          childResults.push(await io!.callTool("write_file", { path: file, content: savedMarker }));
          childResults.push(await io!.callTool(reviewerRead.name, reviewerRead.args));
          return { status: "ok", output: "Synthetic child read.", text: "Synthetic child read.",
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 2, durationMs: 0 }, trace: operation.position };
        },
        close() {},
      }) } } : {}),
    },
    runner: {
      async runFormat3(_bundle, _entry, _input, dispatch) {
        if (!checkReviewerWrites) throw new Error("Unexpected fixture format 3 code tool invocation.");
        const denied = await dispatch({ kind: "callTool", position: "c0", name: "write_file", args: { path: file, content: savedMarker } });
        const read = await dispatch({ kind: "callTool", position: "c1", ...reviewerRead });
        const child = await dispatch({ kind: "run", position: "c2", request: { agent: "fixture_child", prompt: "Read the synthetic reference." } });
        return { status: "ok", value: { denied, read, child } };
      },
      run: async (_bundle, _entry, _input, io) => {
        const result = [];
        if (checkReviewerWrites) brokerResults.push(await io.callTool("write_file", { path: file, content: savedMarker }));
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
  const allowedTools = ["ask_label", "ordinary", "lookup_reference", "lookup_archive", "list_files", "read_file", "search_files",
    ...(turnAttachment ? ["write_file", "delete_file"] : []), ...Object.keys(nativeWriterTools)];
  const attachedTurnLimits = turnAttachment && hookProfile
    ? { accounting: "logical-turn" as const, maxCostUsd: 0.1, price: () => 0, subAgentMaxCostUsd: () => 0.01 }
    : undefined;
  const makeRegistry = (replacement = false, workflowStepLimit?: number) => createHarnessSnapshotRegistry({
    runtime: build,
    ...(replacement || turnAttachment ? { stepPolicy: "explicit" as const } : {}),
    ...(workflowStepLimit === undefined ? {} : { workflowStepLimit }),
    ...(ownerMaxSteps === undefined ? {} : { turnLimits: { maxSteps: ownerMaxSteps } }),
    ...(attachedTurnLimits === undefined ? {} : { turnLimits: attachedTurnLimits, accounting: digest("synthetic accounting") }),
    ...(format === 2 ? { code } : {}),
    ...(hookProfile ? { assertCurrent: (snapshot) => { expect([2, 3]).toContain(snapshot.format); } } : {}),
    tools: {
      ask_label: { tool: ask, implementationHash: build, effect: "write" },
      ordinary: { tool: ordinary, implementationHash: build, effect: "read" },
      ...Object.fromEntries(Object.entries(nativeWriterTools).map(([name, tool]) => [name, { tool, implementationHash: build, effect: "write" as const }])),
    },
    envelope: {
      allowedTools,
      defaultTools: allowedTools,
    },
    capabilities: {
      installation: digest(replacement ? "replacement fixture installation" : "fixture installation"),
      authorize: (context, asked) => {
        expect(context.sessionId).toBe("fixture");
        expect(context.snapshot.format).toBe(hookProfile && context.snapshot.format === 3 ? 3 : format);
        uses.push(...asked);
        questions.push(asked);
        if (!state.authorized || questions.length >= state.revokedFrom || asked.some(use =>
          (use.kind === "mcp" && ((state.denyDispatch && use.phase === "dispatch") || (state.denyResult && use.phase === "result"))) ||
          (state.denyAsk && use.kind === "human-input" && use.phase === "request"))) return false;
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
      ...(turnAttachment ? { attachedMemory: {
        async load(_context, turnId) {
          loads.push(turnId);
          return { receipt: "synthetic_checked_copy", memory: [{ harnessDir: layer.harnessDir, backend: {
            load: () => ({ files: { "guide.md": attachedContents } }),
            store: request => {
              attachedStores.push(request);
              attachedContents = request.changes.updated["guide.md"] ?? attachedContents;
            },
          } }] };
        },
        isCurrent: () => state.authorized,
      } } : { memory: {
        policy: digest("read-only attached fixture"), layers: [layer],
        load: async (_context, turnId) => {
          loads.push(turnId);
          return state.availableLayer ? [{
            id: layer.id, harnessDir: layer.harnessDir, receipt: state.receipt,
            files: { "guide.md": "Fixture memory bytes." }, index: ["guide.md"],
          }] : [];
        },
      } }),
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
    tools: { ask_label: ask, ordinary, ...nativeWriterTools }, executionRegistry: installedRegistry, humanInput, runtime: { bash: false },
    ...(attachedTurnLimits === undefined ? {} : { turnLimits: attachedTurnLimits }),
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
  return { calls, uses, questions, codeUses, hookUses, brokerResults, childResults, delivered, loads, seen, state, snapshot, codeRequest, attachedStores, nativeWrite,
    registry, makeRegistry, harnessFor, makeHooks, hookModules, context,
  };
}

function names(input: ProviderInput) {
  return (input.tools ?? []).flatMap(tool => tool.type === "function" ? [tool.name] : []);
}

const attachedTools = ["list_files", "read_file", "search_files", "write_file", "delete_file"];
const attachedMarker = "SYNTHETIC_ATTACHED_MEMORY_452";
const savedMarker = "SYNTHETIC_SAVED_MEMORY_164";

async function attachedFixture(dir: string, steps: readonly Step[], policy: "legacy" | "explicit" = "legacy") {
  const seen: ProviderInput[] = [];
  const model = modelFor(steps, seen);
  const stores: Parameters<NonNullable<NonNullable<HarnessMemoryOptions["backend"]>["store"]>>[0][] = [];
  const loads: string[] = [];
  const checks: (AbortSignal | undefined)[] = [];
  const state = { mounted: true, writable: true, current: true, receipt: "fixture_view" };
  let nativeToolSawMemory: boolean | undefined;
  const checkWorkspace = tool({
    inputSchema: z.strictObject({}),
    execute: async (_input, execution) => {
      const { session } = execution as typeof execution & { session: HarnessSession };
      nativeToolSawMemory = await session.files.read(file).then(() => true, () => false);
      return { workspace: "checked" };
    },
  });
  const make = (attached: boolean) => {
    const allowedTools = attached ? ["check_workspace", ...attachedTools] : ["check_workspace"];
    return createHarnessSnapshotRegistry({
      runtime: build,
      ...(policy === "explicit" ? { stepPolicy: "explicit" as const } : {}),
      tools: { check_workspace: { tool: checkWorkspace, implementationHash: build, effect: "read" } },
      envelope: { allowedTools, defaultTools: allowedTools },
      capabilities: {
        installation: digest("attached memory fixture"),
        authorize: request => request.sessionId === "fixture" ? "attached_fixture" : false,
        ...(attached ? { attachedMemory: {
          load: async (_context, turnId) => {
            loads.push(turnId);
            return { receipt: state.receipt, memory: state.mounted ? [{
              harnessDir: layer.harnessDir,
              canWrite: () => state.writable,
              savePolicy: { waits: true, pinsWait: true },
              backend: {
                includeTurnId: true,
                load: () => ({ files: { "guide.md": attachedMarker }, cursor: "fixture_cursor" }),
                store: value => { stores.push(value); },
              },
            }] : [] };
          },
          isCurrent: (_request, _turnId, _receipt, toolScope) => {
            expect(toolScope?.aborted).not.toBe(true);
            checks.push(toolScope);
            return state.current;
          },
        } } : {}),
      },
    });
  };
  const registry = await make(true);
  const snapshotFor = (r: typeof registry) => r.snapshot(r.admit({ harnessFormat: 1, system: "Use the fixture.", files: {} }).content,
    { model, ...r.capabilityPins! });
  const snapshot = await snapshotFor(registry);
  const harness = createHarness({ host: localHost({ dataDir: dir, sandbox: "in-process" }), model,
    tools: { check_workspace: checkWorkspace }, executionRegistry: registry, runtime: { bash: false },
  });
  return { make, snapshotFor, registry, snapshot, harness, model, loads, checks, seen, state, stores,
    nativeToolSawMemory: () => nativeToolSawMemory };
}

const attachedModes = [
  ["generate", "legacy"], ["stream", "legacy"], ["generate", "explicit"], ["stream", "explicit"],
] as const;

describe.each(attachedModes)("Format 1 turn-attached memory with %s and %s steps", (mode, policy) => {
  const run = (f: Awaited<ReturnType<typeof attachedFixture>>, session = "fixture", codeFlow?: unknown) => {
    const options = { harness: f.harness, session, prompt: "Use the fixture.", executionSnapshot: f.snapshot,
      ...(codeFlow === undefined ? {} : { codeFlow: codeFlow as never }),
    };
    return mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
  };

  it.each([false, true])("keeps installed step rules without starting an inline progress check (inline option: %s)", configured =>
    withTempDir(async dir => {
      // Repeated calls and step 30 would both trigger checks on an opted-in inline turn.
      const read = { toolName: "read_file", input: { path: file } };
      const f = await attachedFixture(dir, Array.from({ length: 31 }, () => read), policy);
      const installed = structuredClone(f.snapshot);
      f.harness.config.host.snapshotSettingsStepLimit = 31;
      const checkerRequests: ProviderInput[] = [];
      const checks: HarnessEvent[] = [];
      const options = {
        harness: f.harness, session: "fixture", prompt: "Read the fixture.", executionSnapshot: f.snapshot,
        ...(configured ? { progressCheck: { firstAtStep: 1, agent: { model: modelFor([], checkerRequests) } } } : {}),
        onEvent: (event: HarnessEvent) => { if (event.type === "harness.progress_check.completed") checks.push(event); },
      };
      const result = mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
      if (policy === "legacy") {
        await expect(result).rejects.toMatchObject({ name: "StepLimitExceeded", details: { maxSteps: 20 } });
      } else {
        await expect(result).resolves.toMatchObject({ status: "completed", stopReason: "stop-condition", snapshotSettingsStepLimit: 31 });
      }
      expect(f.seen).toHaveLength(policy === "legacy" ? 20 : 31);
      expect(JSON.stringify(f.seen[1]?.prompt)).toContain(attachedMarker);
      expect(checkerRequests).toEqual([]);
      expect(checks).toEqual([]);
      expect(f.snapshot).toEqual(installed);
    }));

  it("asks before and after each memory tool call in its own scope, and keeps save checks fresh", () =>
    withTempDir(async dir => {
      const f = await attachedFixture(dir, [
        { toolName: "read_file", input: { path: file } },
        { toolName: "write_file", input: { path: file, content: savedMarker } },
        { text: "Synthetic reply." },
      ], policy);
      expect(await run(f)).toMatchObject({ status: "completed", persistence: { status: "succeeded" } });
      if (policy === "explicit") expect(f.registry.ownerLimits.maxSteps).toBeUndefined();
      const scoped = f.checks.filter(scope => scope !== undefined);
      const [read, write] = new Set(scoped);
      expect(scoped).toEqual([read, read, write, write]);
      expect(read?.aborted).toBe(true);
      expect(write?.aborted).toBe(true);
      expect(f.checks.at(-1)).toBeUndefined();
      expect(f.stores).toHaveLength(1);
    }));

  it("reuses the same installation across turns with different grants and saves through the private checkout", () =>
    withTempDir(async dir => {
      const f = await attachedFixture(dir, [
        { toolName: "read_file", input: { path: file } },
        { toolName: "check_workspace", input: {} },
        { toolName: "write_file", input: { path: file, content: savedMarker } },
        { text: "Saved" },
        { toolName: "read_file", input: { path: file } },
        { text: "No memory" },
      ], policy);
      const outcome = await run(f);
      expect(outcome).toMatchObject({ status: "completed", persistence: { status: "succeeded" } });
      expect(f.stores).toHaveLength(1);
      expect(f.stores[0]).toMatchObject({ turnId: f.loads[0], cursor: "fixture_cursor", harnessDir: layer.harnessDir });
      expect(f.stores[0]?.changes.updated["guide.md"]).toEqual(new TextEncoder().encode(savedMarker));
      expect(f.nativeToolSawMemory()).toBe(false);
      expect(JSON.stringify(f.seen[2]?.prompt)).toContain(attachedMarker);
      await expect(outcome.session.files.read(file)).rejects.toMatchObject({ code: "ENOENT" });

      f.state.mounted = false;
      f.state.receipt = "fixture_empty_view";
      const empty = await run(f);
      expect(empty).toMatchObject({ status: "completed", persistence: { status: "not-configured" } });
      expect(f.stores).toHaveLength(1);
      expect(f.loads[1]).not.toBe(f.loads[0]);
      expect(names(f.seen[4]!)).toEqual(names(f.seen[0]!));
      expect(JSON.stringify(f.seen[5]?.prompt)).not.toContain(attachedMarker);
      expect(JSON.stringify(f.seen[5]?.prompt)).toContain("This turn has no attached memory.");
      expect(JSON.stringify(f.snapshot)).not.toMatch(/fixture_empty_view|fixture_view|persistent\/reference/);
      expect(await f.snapshotFor(await f.make(true))).toEqual(f.snapshot);
    }));

  it("respects a read-only grant and refuses other sessions, code flow, and revoked views", () =>
    withTempDir(async dir => {
      const f = await attachedFixture(dir, [
        { toolName: "write_file", input: { path: file, content: savedMarker } },
        { text: "Done" },
      ], policy);
      await expect(run(f, "other")).rejects.toThrow(/authorization was refused/);
      await expect(run(f, "fixture", {})).rejects.toThrow(/Pinned code flow requires a fresh inline turn/);
      expect(f.loads).toEqual([]);
      f.state.current = false;
      await expect(run(f)).rejects.toThrow(/no longer authorized/);
      expect(f.seen).toEqual([]);
      f.state.current = true;
      f.state.writable = false;
      expect(await run(f)).toMatchObject({ persistence: { status: "succeeded", commits: [{ status: "skipped" }] } });
      expect(f.stores).toEqual([]);
      expect(JSON.stringify(f.seen.at(-1)?.prompt)).toContain("read-only in this conversation");
    }));

  it("reports a refused final save and retains the authorized reply", () =>
    withTempDir(async dir => {
      const f = await attachedFixture(dir, [
        { toolName: "write_file", input: { path: file, content: savedMarker } },
        { text: "Done" },
      ], policy);
      const onPersistenceError = vi.fn();
      const events: HarnessEvent[] = [];
      const options = { harness: f.harness, session: "fixture", prompt: "Use the fixture.", executionSnapshot: f.snapshot, onPersistenceError,
        onEvent: (event: HarnessEvent) => {
          events.push(event);
          if (event.type === "harness.model.responded" && f.seen.length === 2) f.state.current = false;
        },
      };
      const streamed = mode === "stream" ? streamHarness(options) : undefined;
      const outcome = await (streamed?.finished ?? generateHarness(options));
      const failed = { harnessDir: layer.harnessDir, status: "failed", error: { message: expect.stringContaining("no longer authorized") } };
      expect(outcome).toMatchObject({ status: "completed", persistence: { status: "failed", failedCommits: [failed] } });
      expect(streamed ? await streamed.text : "text" in outcome && outcome.text).toBe("Done");
      expect(onPersistenceError).toHaveBeenCalledOnce();
      expect(onPersistenceError.mock.calls[0]?.[0]).toMatchObject({ failedCommits: [failed] });
      expect(events.map(event => event.type)).toContain("harness.persistent_dir.commit.failed");
      expect(events.map(event => event.type)).not.toContain("harness.persistent_dir.commit.succeeded");
      expect(JSON.stringify(f.seen[1]?.prompt)).toContain('"ok":true');
      expect(f.stores).toEqual([]);
    }));
});

it("checks the parked grant and keeps legacy installations on their original pins", () =>
  withTempDir(async dir => {
    const f = await attachedFixture(dir, []);
    const legacy = await f.make(false);
    const old = await f.snapshotFor(legacy);
    expect(legacy.capabilityPins).toEqual({
      toolState: digest({ installation: digest("attached memory fixture"), mcp: [], humanInput: null }),
      memorySnapshot: digest({ installation: digest("attached memory fixture"), policy: null, layers: [] }),
    });
    expect(await (await f.make(false)).verify(old, f.model)).toMatchObject({ snapshot: old });
    await expect(f.registry.verify(old, f.model)).rejects.toThrow(/pinned snapshot/);
    const context = { snapshot: f.snapshot, sessionId: "fixture" };
    const first = f.registry.prepareCapabilities(context, undefined, undefined)!;
    await first.mountMemory("turn_fixture", async () => {});
    const receipts = first.receipts();
    const resumedContext = { ...context, continuationId: "fixture_continuation" };
    expect(() => f.registry.prepareCapabilities(resumedContext, undefined, { scope: receipts.scope, memory: {} }))
      .toThrow(/snapshotReceipts\/attachedMemory/);
    expect(() => f.registry.prepareCapabilities(resumedContext, undefined, { ...receipts,
      attachedMemory: { mode: receipts.attachedMemory?.mode, view: receipts.attachedMemory?.grant },
    })).toThrow(/snapshotReceipts\/attachedMemory/);
    const resumed = f.registry.prepareCapabilities(resumedContext, undefined, receipts)!;
    await expect(resumed.mountMemory("turn_fixture", async () => {})).resolves.toBeUndefined();
    f.state.receipt = "changed_fixture_view";
    const stale = f.registry.prepareCapabilities(resumedContext, undefined, receipts)!;
    await expect(stale.mountMemory("turn_fixture", async () => {})).rejects.toThrow(/parked attached memory grant/);
    for (const format of [2, 3]) {
      await expect(f.registry.verifyCode({ format }, f.model, "fixture")).rejects.toThrow(/Invalid snapshot warnings/);
    }
  }));

it("does not open another attached-memory tool scope after a failed check in the turn", () =>
  withTempDir(async dir => {
    const f = await attachedFixture(dir, []);
    const capabilities = f.registry.prepareCapabilities({ snapshot: f.snapshot, sessionId: "fixture" }, undefined, undefined)!;
    await capabilities.mountMemory("turn_fixture", async () => {});
    const check = () => capabilities.withMemoryToolInvocation!("read_file", undefined, () => capabilities.checkCurrent());
    f.state.current = false;
    await expect(check()).rejects.toThrow(/attached memory is no longer authorized/);
    f.state.current = true;
    const checks = f.checks.length;
    await expect(check()).rejects.toThrow(/attached memory is no longer authorized/);
    expect(f.checks).toHaveLength(checks);
  }));

it.each([2, 3] as const)("keeps a Format %i named-memory snapshot on its signed catalog", format =>
  withTempDir(async dir => {
    const legacy = await fixture(dir, [
      { toolName: "read_file", input: { path: file } },
      { text: "Synthetic answer." },
    ], 2, [], format === 3);
    const snapshot = format === 2 ? legacy.snapshot : await legacy.registry.codeSnapshot(
      await legacy.registry.admitCode({ ...legacy.codeRequest, harnessFormat: 3 }), legacy.context);
    const stored = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
    // Rebuilding the registry must preserve the exact execution and memory pins of a stored snapshot.
    const reopened = await legacy.makeRegistry();
    expect((await reopened.verifyCode(stored, legacy.context.model, "fixture")).snapshot).toEqual(stored);

    const attached = await attachedFixture(dir, []);
    await expect(attached.registry.verifyCode(stored, legacy.context.model, "fixture")).rejects.toThrow(/pinned snapshot installation or owner policy/);
    expect(attached.loads).toEqual([]);
    expect(attached.stores).toEqual([]);

    const result = await generateHarness({ harness: legacy.harnessFor(legacy.context.model, reopened),
      session: "fixture", prompt: "Read the pinned synthetic layer.", executionSnapshot: stored });
    expect(result).toMatchObject({ status: "completed", text: "Synthetic answer." });
    expect(names(legacy.seen[0]!)).toContain("read_file");
    expect(names(legacy.seen[0]!)).not.toContain("write_file");
    expect(JSON.stringify(legacy.seen[1]?.prompt)).toContain("Fixture memory bytes.");
  }));

it.each([2, 3] as const)("keeps Format %i fallback and replay outside a writable memory checkout", format =>
  withTempDir(async dir => {
    const f = await fixture(dir, [], 2, [], format === 3);
    const snapshot = format === 2 ? f.snapshot : await f.registry.codeSnapshot(
      await f.registry.admitCode({ ...f.codeRequest, harnessFormat: 3 }), f.context);
    const { installation, scope } = await f.registry.verifyCode(snapshot, f.context.model, "fixture");
    const write = vi.fn();
    for (const mode of ["live", "shadow", "replay", "workshop"] as const) {
      // Without the attached capability, even an approving model route cannot run this write.
      const guard = codeToolAccess({ ...installation, mode: () => mode, classify: () => "write", authorize: () => true }, scope).rawGuard;
      await expect(guard.dispatch("write_file", { path: file, content: "Synthetic edit" }, "write",
        { toolCallId: "synthetic-model-write", context: undefined, messages: [] }, false, false, write, vi.fn()))
        .rejects.toThrow(/qualified effect adapter/);
      if (mode !== "live") {
        await expect(guard.dispatch("write_file", { path: file, content: "Synthetic edit" }, "write",
          { toolCallId: "synthetic-model-write", context: undefined, messages: [] }, false, true, write, vi.fn()))
          .rejects.toThrow(/qualified effect adapter/);
      }
    }
    const conflicts = [
      { installed: "read", declared: "write" }, { installed: "write", declared: "read" },
    ] as const;
    for (const { installed, declared } of conflicts) {
      const guard = codeToolAccess({ ...installation, mode: () => "live", classify: () => declared, authorize: () => true }, scope).rawGuard;
      await expect(guard.dispatch("write_file", {}, installed,
        { toolCallId: "synthetic-model-write", context: undefined, messages: [] }, false, true, write, vi.fn()))
        .rejects.toThrow(/qualified effect adapter/);
    }
    const denied = codeToolAccess({ ...installation, mode: () => "live", classify: () => "write", authorize: () => false }, scope).rawGuard;
    await expect(denied.dispatch("write_file", {}, "write",
      { toolCallId: "synthetic-model-write", context: undefined, messages: [] }, false, true, write, vi.fn()))
      .rejects.toThrow(/Current authority refused/);
    const harness = f.harnessFor();
    const session = await harness.config.host.sessions.getOrCreate({ id: "fixture" });
    const prepared = await prepareSnapshotTurn({ harness, executionSnapshot: snapshot }, session);
    expect(() => startCodeSnapshotRun(prepared, undefined, true, { turnId: "synthetic-turn", runId: "synthetic-run" }))
      .toThrow(/qualified result and effect receipt adapter/);
    expect(write).not.toHaveBeenCalled();
    expect(f.loads).toEqual([]);
  }));

describe.each([2, 3] as const)("unattached native writers in Format %i", format => {
  it.each(["live", "workshop", "shadow", "replay"] as const)("keeps normal and memory-named writers fenced in %s", mode =>
    withTempDir(async dir => {
      const f = await fixture(dir, [
        { toolName: "write_file", input: {} }, { toolName: "update_inventory", input: {} }, { text: "Finished." },
      ], 2, [], format === 3, undefined, false, true);
      f.state.codeMode = mode;
      const snapshot = format === 3 ? await f.registry.codeSnapshot(
        await f.registry.admitCode({ ...f.codeRequest, harnessFormat: 3 }), f.context) : f.snapshot;
      expect(await generateHarness({ harness: f.harnessFor(), session: "fixture", prompt: "Synthetic write request.", executionSnapshot: snapshot }))
        .toMatchObject({ status: "completed", text: "Finished." });
      expect(names(f.seen[0]!)).toEqual(expect.arrayContaining(["write_file", "update_inventory"]));
      expect(f.nativeWrite).not.toHaveBeenCalled();
      expect(f.attachedStores).toEqual([]);
    }));
});

it.each([2, 3] as const)("keeps Format %i reviewer calls within the read grant beside attached memory", format =>
  withTempDir(async dir => {
    const f = await fixture(dir, [{ toolName: "broker", input: {} }, { text: "Finished." }],
      2, ["lookup_reference"], format === 3, undefined, true, false, true);
    const snapshot = format === 2 ? f.snapshot : await f.registry.codeSnapshot(await f.registry.admitCode({
      ...f.codeRequest, harnessFormat: 3,
      code: { ...f.codeRequest.code,
        tools: f.codeRequest.code.tools.map(tool => ({ ...tool, spawns: ["fixture_child"] })),
        agents: { fixture_child: { instructions: "Read the reference.", tools: ["lookup_reference"], output: { mode: "text" } } },
      },
    }), f.context);
    expect(await generateHarness({ harness: f.harnessFor(), session: "fixture", prompt: "Review the fixture.", executionSnapshot: snapshot }))
      .toMatchObject({ status: "completed", text: "Finished." });
    const refused = { status: "error", reason: "denied" };
    const read = expect.objectContaining({ status: "ok" });
    if (format === 2) expect(f.brokerResults).toEqual([refused, read]);
    else expect(f.childResults).toEqual([refused, read]);
    expect(f.calls).toHaveLength(format === 3 ? 2 : 1);
    const brokerReply = JSON.stringify(f.seen[1]?.prompt);
    expect(brokerReply).toContain("fixture MCP result");
    if (format === 3) expect(brokerReply).toContain(JSON.stringify(refused));
    expect(f.codeUses).toContainEqual(expect.objectContaining({ route: "code", phase: "invoke", tool: "lookup_reference" }));
    expect(f.codeUses).not.toContainEqual(expect.objectContaining({ route: "model", phase: "invoke", tool: "write_file" }));
    expect(f.attachedStores.flatMap(store => Object.keys(store.changes.updated))).toEqual([]);
  }));

describe.each([2, 3] as const)("private memory tools in Format %i", format => {
  it.each([false, true])("preserves named-layer broker reads and reserves attached tools for the model (attached: %s)", attached =>
    withTempDir(async dir => {
      const f = await fixture(dir, [
        { toolName: "broker", input: {} }, { toolName: "read_file", input: { path: file } }, { text: "Finished." },
      ], 2, ["read_file"], format === 3, undefined, attached, false, true);
      const snapshot = format === 2 ? f.snapshot : await f.registry.codeSnapshot(await f.registry.admitCode({
        ...f.codeRequest, harnessFormat: 3,
        code: { ...f.codeRequest.code,
          tools: f.codeRequest.code.tools.map(tool => ({ ...tool, spawns: ["fixture_child"] })),
          agents: { fixture_child: { instructions: "Read the reference.", tools: ["read_file"], output: { mode: "text" } } },
        },
      }), f.context);
      expect(await generateHarness({ harness: f.harnessFor(), session: "fixture", prompt: "Review the fixture.", executionSnapshot: snapshot }))
        .toMatchObject({ status: "completed", text: "Finished." });
      const codePrompt = JSON.stringify(f.seen[1]?.prompt.filter(message => message.role === "tool"));
      if (attached) {
        expect(codePrompt).not.toContain("Fixture memory bytes.");
        const calls = format === 3 ? f.childResults : f.brokerResults;
        expect(calls.at(-1)).toEqual({ status: "error", reason: "denied" });
      } else {
        expect(codePrompt).toContain("Fixture memory bytes.");
      }
      expect(JSON.stringify(f.seen[2]?.prompt.filter(message => message.role === "tool"))).toContain("Fixture memory bytes.");
    }));
});

it.each([2, 3] as const)("does not reopen a recorded cold resume of a Format %i model turn", format =>
  withTempDir(async dir => {
    const f = await fixture(dir, [{ toolName: "ask_label", input: {} }], 2, [], format === 3);
    const snapshot = format === 2 ? f.snapshot : await f.registry.codeSnapshot(await f.registry.admitCode({
      ...f.codeRequest, harnessFormat: 3,
      tools: { ...f.codeRequest.tools, ask_label: { enabled: true } },
    }), f.context);
    const host = f.harnessFor();
    const parked = await generateHarness({ harness: host, session: "fixture", prompt: "Synthetic question.", executionSnapshot: snapshot });
    expect(parked.status).toBe("parked");
    const [request] = await listInputRequests({ harness: host });
    await answerInputRequest({ harness: host, sessionId: "fixture", requestId: request!.requestId, answer: { text: "Blue" } });

    const log = inMemorySessionLog();
    const interrupted = new MockLanguageModelV3({ provider: f.context.model.provider, modelId: f.context.model.modelId, doGenerate: async () => {
      throw new Error("Synthetic interrupted resume.");
    } });
    const first = await resumeParked({ harness: f.harnessFor(interrupted, await f.makeRegistry()), sessionLog: () => log, retryDelayMs: 0 });
    expect(first.failed[0]).toMatchObject({ error: expect.objectContaining({ message: "Synthetic interrupted resume." }), willRetry: true });
    expect(log.events.length).toBeGreaterThan(0);

    const seen: ProviderInput[] = [];
    const loads = f.loads.length;
    const cold = f.harnessFor(modelFor([{ text: "Continued" }], seen), await f.makeRegistry());
    const replay = await resumeParked({ harness: cold, sessionLog: () => log, retryDelayMs: 0 });
    expect(replay.failed).toEqual([expect.objectContaining({ error: expect.objectContaining({
      message: "Durable replay of code snapshots requires a qualified result and effect receipt adapter.",
    }), willRetry: false })]);
    expect(seen).toEqual([]);
    expect(f.loads).toHaveLength(loads);
  }));

it.each([1, 2, 3] as const)("measures the served Format %i model's attached-memory update", format =>
  withTempDir(async dir => {
    const f = await fixture(dir, [
      { toolName: "read_file", input: { path: file } },
      { toolName: "write_file", input: { path: file, content: savedMarker } },
      { text: "Authorized synthetic reply." },
    ], format === 1 ? 1 : 2, ["lookup_reference"], format === 3, undefined, true);
    expect(f.registry.stepPolicy).toBe("explicit");
    expect(f.registry.ownerLimits.maxSteps).toBeUndefined();
    const snapshot = format === 3 ? await f.registry.codeSnapshot(
      await f.registry.admitCode({ ...f.codeRequest, harnessFormat: 3 }), f.context) : f.snapshot;
    const events: HarnessEvent[] = [];
    const run = streamHarness({ harness: f.harnessFor(), session: "fixture", prompt: "Read and update the checked copy.",
      executionSnapshot: snapshot, onEvent: event => { events.push(event); } });
    expect(await run.finished).toMatchObject({ status: "completed" });
    expect(await run.text).toBe("Authorized synthetic reply.");
    expect(JSON.stringify(f.seen[1]?.prompt)).toContain("Fixture memory bytes.");
    expect(f.attachedStores).toHaveLength(1);
    const update = events.filter(event => event.type === "harness.snapshot.tool_effect" && event.metadata?.tool === "write_file");
    expect(f.attachedStores[0]).toMatchObject({ changes: { updated: { "guide.md": new TextEncoder().encode(savedMarker) } } });
    expect(update).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ outcome: "completed" }) }));
  }));

describe.each([1, 2, 3] as const)("recorded recovery of a Format %i attached turn", format => {
  it.each(["before commit", "after commit"] as const)("keeps the store fenced on a cold retry %s", stage =>
    withTempDir(async dir => {
      const f = await fixture(dir, [], format === 1 ? 1 : 2, [], format === 3, undefined, true);
      const snapshot = format === 3 ? await f.registry.codeSnapshot(
        await f.registry.admitCode({ ...f.codeRequest, harnessFormat: 3 }), f.context) : f.snapshot;
      const reply = { text: "Authorized synthetic reply." };
      const script: Step[] = [{ toolName: "write_file", input: { path: file, content: savedMarker } }];
      if (stage === "after commit") script.push(reply);
      const log = inMemorySessionLog();
      const sessionLog = {
        priorEvents: log.priorEvents,
        append: async (event: Parameters<typeof log.append>[0]) => {
          if (stage === "after commit" && event.type === "harness.session.completed")
            throw new Error("Synthetic lost terminal acknowledgment.");
          return log.append(event);
        },
      };
      const options = { session: "fixture", runId: "synthetic-resumable-write", prompt: "Update the checked copy.", executionSnapshot: snapshot };
      const first = f.harnessFor(modelFor(script, []));
      await expect(generateHarness({ ...options, harness: first, sessionLog })).rejects.toThrow();
      expect(log.events.some(event => event.type === "harness.tool_call.succeeded")).toBe(true);
      const saves = () => f.attachedStores.filter(store => Object.hasOwn(store.changes.updated, "guide.md"));
      const knownSaves = stage === "after commit" ? 1 : 0;
      expect(saves()).toHaveLength(knownSaves);
      const knownLoads = f.loads.length;

      const seen: ProviderInput[] = [];
      const reopened = f.harnessFor(modelFor([reply], seen), await f.makeRegistry());
      const retry = generateHarness({ ...options, harness: reopened, sessionLog: log });
      if (format === 1) {
        await expect(retry).resolves.toMatchObject({ status: "completed", text: reply.text });
      } else {
        await expect(retry).rejects.toThrow("Durable replay of code snapshots requires a qualified result and effect receipt adapter.");
        expect(seen).toEqual([]);
        expect(f.loads).toHaveLength(knownLoads);
      }
      expect(saves()).toHaveLength(knownSaves);
    }));
});

describe.each(attachedModes)("Format 1 attached memory pause with %s and %s steps", (mode, policy) => {
  it("saves once when parked and uses a fresh checkout of the same authorized copy on resume", () =>
    withTempDir(async dir => {
      const updatedMarker = "SYNTHETIC_INTERVENING_MEMORY_781";
      const events: { kind: "load" | "save"; session: string; revision: number }[] = [];
      const grants = new Map(["parked", "other"].map(session => [session, {
        actor: session, role: "writer", layer: "fixture_layer", copy: "shared_copy", environment: "production",
      }]));
      let revision = 1;
      let contents = attachedMarker;
      const ask = tool({ inputSchema: z.strictObject({}), execute: async (_, execution) => {
        const { ask } = execution as typeof execution & { ask: HumanInputAsk };
        const outcome = await ask({ question: "Which synthetic label?" }, { key: "fixture-pause", wait: true });
        return outcome.status === "parked" ? outcome.output : { answer: outcome.answer?.text ?? "" };
      } });
      const humanInput = { tool: false as const };
      const tools = ["ask_label", ...attachedTools];
      const make = async (steps: readonly Step[]) => {
        const seen: ProviderInput[] = [];
        const model = modelFor(steps, seen);
        const registry = await createHarnessSnapshotRegistry({
          runtime: build,
          ...(policy === "explicit" ? { stepPolicy: "explicit" as const } : {}),
          tools: { ask_label: { tool: ask, implementationHash: build, effect: "write" } },
          envelope: { allowedTools: tools, defaultTools: tools },
          capabilities: {
            installation: digest("paused attached memory fixture"),
            authorize: ({ sessionId }) => grants.has(sessionId) ? `scope_${sessionId}` : false,
            humanInput: { policy: digest("paused question fixture"), options: humanInput, tools: ["ask_label"] },
            attachedMemory: {
              load: async ({ sessionId }) => {
                const grant = grants.get(sessionId);
                if (!grant) throw new Error("Missing fixture grant");
                const receipt = digest(grant).slice(7);
                return { receipt, memory: [{ harnessDir: layer.harnessDir, pins: [{ path: "guide.md" }], backend: {
                  load: () => {
                    events.push({ kind: "load", session: sessionId, revision });
                    return { files: { "guide.md": contents }, cursor: revision };
                  },
                  store: ({ cursor, changes }) => {
                    const change = changes.updated["guide.md"];
                    if (change === undefined) return;
                    if (cursor !== revision) throw new Error("Stale fixture revision");
                    contents = typeof change === "string" ? change : new TextDecoder().decode(change);
                    events.push({ kind: "save", session: sessionId, revision: ++revision });
                  },
                } }] };
              },
              isCurrent: ({ sessionId }, _turnId, receipt) => {
                const grant = grants.get(sessionId);
                return grant !== undefined && digest(grant).slice(7) === receipt;
              },
            },
          },
        });
        const snapshot = await registry.snapshot(registry.admit({ harnessFormat: 1, system: "Use the fixture.", files: {} }).content,
          { model, ...registry.capabilityPins! });
        const harness = createHarness({ host: localHost({ dataDir: dir, sandbox: "in-process" }), model,
          tools: { ask_label: ask }, executionRegistry: registry, humanInput, runtime: { bash: false } });
        return { registry, snapshot, harness, seen };
      };
      const first = await make([{ toolName: "write_file", input: { path: file, content: savedMarker } },
        { toolName: "ask_label", input: {} }]);
      if (policy === "explicit") expect(first.registry.ownerLimits.maxSteps).toBeUndefined();
      const options = { harness: first.harness, session: "parked", executionSnapshot: first.snapshot, prompt: "Synthetic pause" };
      const parked = await (mode === "generate" ? generateHarness(options) : streamHarness(options).finished);
      if (parked.status !== "parked") throw new Error("The synthetic turn did not park.");
      expect(events).toEqual([{ kind: "load", session: "parked", revision: 1 }, { kind: "save", session: "parked", revision: 2 }]);
      expect(contents).toBe(savedMarker);

      const other = await make([{ toolName: "write_file", input: { path: file, content: updatedMarker } }, { text: "Changed" }]);
      expect(await generateHarness({ harness: other.harness, session: "other", executionSnapshot: other.snapshot, prompt: "Synthetic update" }))
        .toMatchObject({ status: "completed", persistence: { status: "succeeded" } });
      expect(contents).toBe(updatedMarker);
      const { snapshotReceipts } = await parkedTurnDecision({ services: first.harness.config.host.durable,
        session: parked.session, continuationId: parked.continuationId });
      const grant = grants.get("parked")!;
      for (const changed of [{ actor: "different_actor" }, { role: "reader" }, { layer: "different_layer" },
        { copy: "other_copy" }, { environment: "staging" }]) {
        grants.set("parked", { ...grant, ...changed });
        const candidate = await make([]);
        const binding = candidate.registry.prepareCapabilities({ sessionId: "parked", snapshot: candidate.snapshot,
          continuationId: parked.continuationId }, humanInput, snapshotReceipts)!;
        await expect(binding.mountMemory("refused_fixture_turn", async () => {})).rejects.toThrow(/parked attached memory grant/);
        expect(candidate.seen).toEqual([]);
      }
      grants.set("parked", grant);
      const request = (await listInputRequests({ harness: first.harness }))[0]!;
      await answerInputRequest({ harness: first.harness, sessionId: "parked", requestId: request.requestId, answer: { text: "Blue" } });
      const resumed = await make([{ toolName: "read_file", input: { path: file } }, { text: "Continued" }]);
      expect(resumed.snapshot.executionHash).toBe(first.snapshot.executionHash);
      const result = await resumeParked({ harness: resumed.harness, retryDelayMs: 0 });
      expect(result.failed).toEqual([]);
      expect(result.resumed[0]?.result).toMatchObject({ status: "completed", text: "Continued" });
      expect(events).toEqual([
        { kind: "load", session: "parked", revision: 1 }, { kind: "save", session: "parked", revision: 2 },
        { kind: "load", session: "other", revision: 2 }, { kind: "save", session: "other", revision: 3 },
        { kind: "load", session: "parked", revision: 3 },
      ]);
      const resumeSystem = JSON.stringify(resumed.seen[0]?.prompt.filter(message => message.role === "system"));
      expect(resumeSystem).toContain(updatedMarker);
      expect(resumeSystem).not.toContain(attachedMarker);
      expect(resumeSystem).not.toContain(savedMarker);
      expect(JSON.stringify(resumed.seen[1]?.prompt.filter(message => message.role === "tool"))).toContain(updatedMarker);
    }));
});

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
        expect(names(input).sort()).toEqual(["ask_label", "list_files", "lookup_reference", "read_file", "search_files"]);
      }
      expect(JSON.stringify(f.seen)).toContain("fixture MCP result");
      expect(JSON.stringify(f.seen)).toContain("guide.md");
      expect(JSON.stringify(f.seen)).toContain("Fixture memory bytes.");
      expect(result).toMatchObject({ persistence: { status: "not-configured" } });
      await expect(result.session.files.read(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.stringify(f.snapshot)).not.toMatch(/Fixture memory bytes|revision_first|authority_fixture/);
    }));

  const everything = ["turn", "memory:disclose", "mcp:disclose", "human-input:disclose"];
  // What the turn asks, in order, with what ran before it: model calls, MCP calls.
  const boundaries = ([
    ["the start", everything, 0, 0],
    ["opening memory", ["turn", "memory:load"], 0, 0],
    ["saving the memory index", everything, 0, 0],
    ["the first model call", everything, 0, 0],
    ["the MCP tool in a code turn", everything, 1, 0],
    ["sending the MCP call", [...everything, "mcp:dispatch"], 1, 0],
    ["showing the MCP result", [...everything, "mcp:result"], 1, 1],
    ["the second model call", everything, 1, 1],
    ["the memory read", everything, 2, 1],
    ["showing the memory read", everything, 2, 1],
    ["the last model call", everything, 2, 1],
  ] as const).filter(([name]) => format === 2 || !name.endsWith("in a code turn"));
  const steps = [
    { toolName: "lookup_reference", input: { id: "sample" } }, { toolName: "read_file", input: { path: file } }, { text: "Done" },
  ];

  it("asks one question at each boundary of the turn", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, steps, format);
      expect(await run(f)).toMatchObject({ status: "completed" });
      expect(f.questions.map(asked => asked.map(use => "phase" in use ? `${use.kind}:${use.phase}` : use.kind)))
        .toEqual(boundaries.map(([, asked]) => asked));
    }));

  it.each(boundaries.map(([name, , models, calls], index) => ({ name, models, calls, index })))(
    "stops when access ends before $name", ({ models, calls, index }) =>
    withTempDir(async dir => {
      const f = await fixture(dir, steps, format);
      f.state.revokedFrom = index + 1;
      await expect(run(f)).rejects.toThrow();
      expect(f.seen).toHaveLength(models);
      expect(f.calls).toHaveLength(calls);
      if (models < 2) expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
    }));

  it("neither saves nor traces memory that went away while it loaded", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, steps, format);
      f.state.revokedFrom = 3;
      const events: HarnessEvent[] = [];
      const options = { harness: f.harnessFor(), session: "fixture", prompt: "Read the fixture.", executionSnapshot: f.snapshot,
        onEvent: (event: HarnessEvent) => { events.push(event); } };
      await expect(mode === "generate" ? generateHarness(options) : streamHarness(options).finished).rejects.toThrow(/authoriz/i);
      expect(f.loads).toHaveLength(1);
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain("guide.md");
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
  async function hookFixture(dir: string, attached = false) {
    const f = await fixture(dir, [
      { toolName: "lookup_reference", input: { id: "sample" } },
      { toolName: "read_file", input: { path: file } },
      ...(attached ? [{ toolName: "write_file", input: { path: file, content: savedMarker } }] : []),
      { text: "Fixture draft" },
    ], 2, [], true, undefined, attached);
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
      expect(names(f.seen[0]!).sort()).toEqual(["list_files", "lookup_reference", "read_file", "search_files"]);
      expect(JSON.stringify(f.seen[1])).toContain("shaped fixture");
      expect(JSON.stringify(f.seen[2])).toContain("Fixture memory bytes.");
      expect(JSON.stringify(f.seen)).not.toContain("fixture MCP result");
      expect(f.codeUses).toContainEqual(expect.objectContaining({ route: "model", phase: "disclose", tool: "lookup_reference", value: { label: "shaped fixture" } }));
      expect(f.uses).toContainEqual(expect.objectContaining({ kind: "mcp", phase: "result", args: { id: "sample" } }));
    }));

  it("saves through the model's attached capability with a shaper and reply filler installed", () =>
    withTempDir(async dir => {
      const f = await hookFixture(dir, true);
      expect(await run(f)).toMatchObject({ status: "completed", declaredOutput: {
        name: "reference", kind: "card", value: { label: "filled fixture" },
      } });
      expect(f.attachedStores).toEqual([expect.objectContaining({ changes: expect.objectContaining({
        updated: { "guide.md": new TextEncoder().encode(savedMarker) },
      }) })]);
      expect(f.hookUses).toEqual([
        { entry: "shape", input: { tool: "lookup_reference", result: { label: "projected fixture" } } },
        { entry: "fill", input: { draftReply: { text: "Fixture draft" } } },
      ]);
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
