import { asSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { createHarnessSnapshotRegistry, type CodeToolInstallation } from "../execution-snapshot.js";
import { digest } from "../harness-contract-v1/harness.js";
import { answerInputRequest, listInputRequests } from "../human-input/answers.js";
import { localHost } from "../local-host/index.js";
import type { CodeToolCallResult } from "../reviewer-code-contract.js";
import type { SnapshotCapabilityUse, SnapshotMcpOperation } from "../snapshot-capabilities.js";
import { withTempDir } from "../test/temp.js";
import { generateHarness } from "./generate-harness.js";
import { resumeParked } from "./resume-parked.js";
import { streamHarness } from "./stream-harness.js";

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

async function fixture(dir: string, steps: readonly Step[], format: 1 | 2, brokerCalls: readonly string[] = []) {
  const seen: ProviderInput[] = [];
  const model = modelFor(steps, seen);
  const calls: string[] = [];
  const uses: SnapshotCapabilityUse[] = [];
  const codeUses: Parameters<CodeToolInstallation["authorize"]>[1][] = [];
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
      expect(snapshot.format).toBe(2);
      expect(sessionId).toBe("fixture");
    },
    authorize: (_scope, use) => {
      codeUses.push(use);
      return use.route !== "code" || use.tool !== "lookup_reference" || use.phase !== state.denyCodePhase;
    },
    classify: (_scope, name) => name === "ask_label" ? state.askEffect : "read",
    mode: () => "live",
    loadArtifacts: (files) => Object.hasOwn(files, brokerFile) ? { [brokerFile]: "export function broker() {}" } : {},
    compileSchema: () => (value) => z.strictObject({}).safeParse(value).success,
    runner: {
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
  const makeRegistry = () => createHarnessSnapshotRegistry({
    runtime: build,
    ...(format === 2 ? { code } : {}),
    tools: {
      ask_label: { tool: ask, implementationHash: build, effect: "write" },
      ordinary: { tool: ordinary, implementationHash: build, effect: "read" },
    },
    envelope: {
      allowedTools: ["ask_label", "ordinary", "lookup_reference", "lookup_archive", "list_files", "read_file", "search_files"],
      defaultTools: ["ask_label", "ordinary", "lookup_reference", "lookup_archive", "list_files", "read_file", "search_files"],
    },
    capabilities: {
      installation: digest("fixture installation"),
      authorize: (context, use) => {
        expect(context.sessionId).toBe("fixture");
        expect(context.snapshot.format).toBe(format);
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
    tools: { lookup_archive: { enabled: false }, ordinary: { enabled: false } },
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
      shapers: [], outputs: [],
    },
  };
  const context = { model, ...registry.capabilityPins! };
  const snapshot = format === 2
    ? await registry.codeSnapshot(await registry.admitCode(codeRequest), context)
    : await registry.snapshot(registry.admit({ ...request, harnessFormat: 1 }).content, context);
  const harnessFor = (selectedModel = model, installedRegistry = registry) => createHarness({
    host: localHost({ dataDir: dir, sandbox: "in-process" }), model: selectedModel,
    tools: { ask_label: ask, ordinary }, executionRegistry: installedRegistry, humanInput, runtime: { bash: false },
  });
  return { calls, uses, codeUses, brokerResults, delivered, loads, seen, state, snapshot, codeRequest, registry, makeRegistry, harnessFor };
}

function names(input: ProviderInput) {
  return (input.tools ?? []).flatMap(tool => tool.type === "function" ? [tool.name] : []);
}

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
      expect((await run(f)).status).toBe("parked");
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
        return;
      }
      const continued = await resumeParked({ harness: cold, retryDelayMs: 0 });
      expect(continued.failed).toEqual([]);
      expect(continued.resumed[0]?.result).toMatchObject({ status: "completed", text: "Continued" });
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
          ...f.codeRequest, code: { ...f.codeRequest.code, tools: [{ ...f.codeRequest.code.tools[0], calls: ["ordinary"], hides: [] }] },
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
