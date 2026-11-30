import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { CodeFlowTurn } from "../code-flow/types.js";
import { createHarness } from "../create-harness.js";
import { createHarnessSnapshotRegistry } from "../execution-snapshot.js";
import { digest, textDigest, type Json } from "../harness-contract-v1/harness.js";
import { localHost } from "../local-host/index.js";
import type { CodeRunner, CodeRunnerResult, CodeSchema, HarnessCodeExecutionSnapshot } from "../reviewer-code-contract.js";
import { createHarnessCodeHooks, HarnessCodeHookError } from "../reviewer-code-hooks.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessEvent } from "../types.js";
import { generateHarness } from "./generate-harness.js";
import { streamHarness } from "./stream-harness.js";

const message = "Latest synthetic blue inventory request";
const olderMessage = "Earlier synthetic inventory request";
const raw = "INTERNAL_INVENTORY_NOTE";
const draft = "Draft with INTERNAL_DRAFT_NOTE";
const modulePath = "inventory.ts";
const source = "export const shape = () => ({ count: 3 });\nexport const fill = () => null;\n";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const hash = digest(null);
const output = { name: "stock_card", kind: "card", value: { count: 3 } };

type Snapshot = HarnessCodeExecutionSnapshot<Record<string, never>>;
type FixtureOptions = {
  required?: boolean;
  allowRaw?: boolean;
  allowChat?: boolean;
  userContext?: boolean;
  unredacted?: boolean;
  fill?: CodeRunnerResult;
  shape?: CodeRunnerResult;
  wallMs?: number;
  never?: "fill" | "shape";
  noHooks?: boolean;
  revokeAfter?: "fill" | "shape";
  changedArtifact?: boolean;
  vetoPresentationAtDelivery?: boolean;
  compile?: "accept" | "reject";
  codeTools?: boolean;
  denyProjectedResult?: boolean;
};

async function fixture(dir: string, options: FixtureOptions = {}) {
  const dispatched = { models: [] as unknown[], tools: 0 };
  const events: HarnessEvent[] = [];
  const calls: Array<{ entry: string; input: Json; fresh: boolean }> = [];
  const handles: Parameters<CodeRunner["run"]>[3][] = [];
  const compiled: CodeSchema[] = [];
  const validated: Json[] = [];
  const compileSchema = (schema: CodeSchema) => {
    compiled.push(schema);
    return async (value: Json) => {
      validated.push(value);
      return options.compile !== "reject";
    };
  };
  let revoked = false;
  let presentationChecks = 0;
  const finish = (callsTool: boolean) => callsTool
    ? { unified: "tool-calls", raw: "tool-calls" } as const
    : { unified: "stop", raw: "stop" } as const;
  const model = new MockLanguageModelV3({
    provider: "synthetic",
    modelId: "inventory",
    doGenerate: async (input) => {
      dispatched.models.push(input);
      const callsTool = dispatched.models.length === 1 && !options.noHooks;
      return {
        content: callsTool
          ? [{ type: "tool-call", toolCallId: "inventory_1", toolName: "inventory", input: "{}" }]
          : [{ type: "text", text: draft }],
        finishReason: finish(callsTool), usage, warnings: [],
      };
    },
    doStream: async (input) => {
      dispatched.models.push(input);
      const callsTool = dispatched.models.length === 1 && !options.noHooks;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (callsTool) {
              controller.enqueue({ type: "tool-call", toolCallId: "inventory_1", toolName: "inventory", input: "{}" });
            } else {
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({ type: "text-delta", id: "t", delta: draft });
              controller.enqueue({ type: "text-end", id: "t" });
            }
            controller.enqueue({ type: "finish", finishReason: finish(callsTool), usage });
            controller.close();
          },
        }),
      };
    },
  });
  const inventory = tool({
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ count: z.number(), internal: z.string().optional() }).strict(),
    execute: async () => {
      dispatched.tools += 1;
      return options.unredacted ? { count: 3 } : { count: 3, internal: raw };
    },
  });
  const hidden = tool({
    inputSchema: z.strictObject({}),
    execute: async (): Promise<{ count: number }> => { throw new Error("Hidden synthetic tool must not run."); },
  });
  const tools = { inventory, hidden };
  const registry = await createHarnessSnapshotRegistry({
    runtime: hash,
    turnLimits: { maxSteps: 4 },
    tools: {
      inventory: { tool: inventory, implementationHash: hash, effect: "read" },
      hidden: { tool: hidden, implementationHash: hash, effect: "read" },
    },
    envelope: {
      allowedTools: ["inventory", "hidden"], requiredTools: [], defaultTools: ["inventory"],
      ownerRules: "Synthetic read-only inventory.",
    },
    ...(options.codeTools ? {
      code: {
        runner: { run: async () => ({ status: "fallback", reason: "runner_unavailable" }) },
        loadArtifacts: () => ({}),
        toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash },
        policy: { capabilityPolicyHash: hash, fallbackPolicyHash: hash, flowPolicyHash: hash, limitsPolicyHash: hash },
        callableTools: [],
        limits: { cpuMs: 10, memoryBytes: 10_000, outputBytes: 1_024 },
        assertCurrent: () => {},
        authorize: (_scope, access) => !options.denyProjectedResult || access.phase !== "disclose" ||
          !(access.value && typeof access.value === "object" && !Array.isArray(access.value) && access.value.count === 43),
        mode: () => "live",
        classify: () => "read",
        compileSchema,
      },
    } : {}),
  });
  const run = (fresh: boolean): CodeRunner => ({
    async run(_bundle, { export: entry }, input, io) {
      calls.push({ entry, input, fresh });
      handles.push(io);
      expect(await io.callTool("inventory", {})).toEqual({ status: "error", reason: "denied" });
      if (options.never === entry) return new Promise(() => {});
      if (options.revokeAfter === entry) revoked = true;
      if (entry === "shape") return options.shape ?? { status: "ok", value: { count: 3 } };
      return options.fill ?? { status: "ok", value: { output: "stock_card", value: { count: 3 } } };
    },
  });
  const codeHooks = createHarnessCodeHooks(registry, {
    runner: run(false),
    createFreshRunner: () => run(true),
    limits: { cpuMs: 10, memoryBytes: 10_000, outputBytes: 1_024, wallMs: options.wallMs ?? 1_000 },
    toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash },
    policy: { capabilityPolicyHash: hash, fallbackPolicyHash: hash, flowPolicyHash: hash, limitsPolicyHash: hash },
    ...(options.compile && !options.codeTools ? { compileSchema } : {}),
    declaredOutputs: {
      stock_card: {
        name: "stock_card", kind: "card",
        schema: {
          type: "object", required: ["count"], properties: { count: { type: "integer" } }, additionalProperties: false,
          ...(options.compile ? { ownerVocabulary: "inventory-count" } : {}),
        },
      },
      silent: { name: "silent", kind: "none", schema: { type: "null" } },
      unlisted: { name: "unlisted", kind: "table", schema: { type: "array" } },
    },
    tools: options.noHooks ? {} : {
      inventory: {
        required: options.required ?? true,
        allowUnshaped: options.allowRaw ?? false,
        projectResult: () => ({ count: 3 }),
        authorizeResult: (value) => {
          if (value && typeof value === "object" && !Array.isArray(value) && typeof value.count === "number") {
            return { count: value.count };
          }
          return undefined;
        },
      },
    },
    allowUserMessage: () => options.userContext ?? true,
    reply: {
      requireTyped: !(options.allowChat || options.noHooks),
      projectDraft: () => ({ text: "Approved inventory draft" }),
      authorizeChat: () => "Approved ordinary chat",
      authorizeOutput: () => !options.vetoPresentationAtDelivery || ++presentationChecks === 1,
    },
    loadModules: () => options.noHooks ? {} : { [modulePath]: options.changedArtifact ? source + "\n" : source },
    assertCurrent: () => { if (revoked) throw new Error("Synthetic authority expired"); },
  });
  const content = registry.admit({ harnessFormat: 1, files: {}, system: "Summarize inventory." }).content;
  const context = { model, toolState: hash, memorySnapshot: hash };
  const hookContent = {
    ...content,
    harnessFormat: 2 as const,
    code: options.noHooks
      ? { files: {}, tools: [], shapers: [], outputs: [] } satisfies Snapshot["content"]["code"]
      : {
          files: { [modulePath]: source }, tools: [],
          shapers: [{ tool: "inventory", file: modulePath, export: "shape" }],
          outputs: [{ file: modulePath, export: "fill", outputs: ["stock_card", "silent"] }],
        } satisfies Snapshot["content"]["code"],
  };
  const snapshot = await codeHooks.snapshot(hookContent, context, options.noHooks ? {} : { [modulePath]: source });
  const harness = createHarness({
    host: localHost({ dataDir: dir }), model, tools, executionRegistry: registry,
    codeHooks, runtime: { bash: false }, trace: { content: { captureToolInputs: true, captureToolOutputs: true } },
    onEvent: (event) => { events.push(event); },
  });
  const messages = [olderMessage, message].map((text, i) => ({
    id: `message_${i}`, role: "user" as const, parts: [{ type: "text" as const, text }],
  }));
  return {
    harness, registry, codeHooks, hookContent, context, snapshot, events, calls, handles,
    dispatched, messages, compiled, validated,
  };
}

async function collect(stream: ReadableStream): Promise<unknown[]> {
  const reader = stream.getReader();
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return chunks;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

for (const mode of ["generate", "stream"] as const) {
  async function execute(f: Awaited<ReturnType<typeof fixture>>, snapshot = f.snapshot, codeFlow?: CodeFlowTurn) {
    const options = {
      harness: f.harness, executionSnapshot: snapshot, messages: f.messages,
      ...(codeFlow === undefined ? {} : { codeFlow }),
    };
    if (mode === "generate") {
      const result = await generateHarness(options);
      if (result.status !== "completed") throw new Error("Expected a completed synthetic turn.");
      return { text: result.text, declaredOutput: result.declaredOutput, chunks: [] };
    }
    const run = streamHarness(options);
    try {
      const [result, text, chunks] = await Promise.all([run.finished, run.text, collect(run.toUIMessageStream())]);
      if (result.status !== "completed") throw new Error("Expected a completed synthetic turn.");
      return { text, declaredOutput: result.declaredOutput, chunks };
    } finally {
      await run.finished.catch(() => {});
    }
  }

  describe(`04d ${mode}`, () => {
    it("refuses mixed flow and snapshot admissions before opening a hook artifact", async () =>
      withTempDir(async (dir) => {
        const { sampleFlow } = await import(new URL("../../docs/code-flow.example.mts", import.meta.url).href) as {
          sampleFlow(): CodeFlowTurn["admission"];
        };
        const f = await fixture(dir, { changedArtifact: true, codeTools: true });
        const flow = { admission: sampleFlow(), input: { count: 3 } };
        await expect(execute(f, f.snapshot, flow)).rejects.toThrow(/fresh inline turn with its own admission/);
        expect(f.dispatched).toEqual({ models: [], tools: 0 });
        expect(f.calls).toEqual([]);
      }));

    it("shapes for the model and delivers only the approved typed presentation", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir);
        const result = await execute(f);
        expect(result.text).toBe("");
        expect(result.declaredOutput).toEqual(output);
        if (mode === "stream") {
          expect(result.chunks.filter((part: any) => part.type === "data-declared-output"))
            .toEqual([{ type: "data-declared-output", data: output }]);
        }
        expect(JSON.stringify(result.chunks)).not.toMatch(/INTERNAL_|text-delta|tool-output/);
        expect(f.calls).toEqual([
          { entry: "shape", fresh: true, input: { tool: "inventory", result: { count: 3 }, turn: { userMessage: message } } },
          { entry: "fill", fresh: false, input: { draftReply: { text: "Approved inventory draft" } } },
        ]);
        expect(await f.handles[0]!.callTool("inventory", {})).toEqual({ status: "error", reason: "expired" });
        expect(JSON.stringify(f.dispatched.models)).not.toMatch(/INTERNAL_INVENTORY_NOTE|"name":"hidden"/);
        expect(JSON.stringify(f.dispatched.models[1])).toContain('"count":3');
        expect(f.dispatched.tools).toBe(1);
        const trace = JSON.stringify(f.events);
        for (const withheld of [message, olderMessage, raw, draft, textDigest(message).slice(7)]) expect(trace).not.toContain(withheld);
        expect(f.events.filter((event) => event.type === "harness.snapshot.hook")).toHaveLength(2);
        expect(f.events.filter((event) => event.type === "harness.snapshot.hook").map((event) => event.metadata))
          .toEqual(["afterToolResult", "beforeReply"].map((surface) => expect.objectContaining({
            executionHash: f.snapshot.executionHash, bundleHash: f.snapshot.pins.code.bundleHash,
            outcome: "applied", durationMs: expect.any(Number), surface,
          })));
      }));

    it.each(["missing", "source", "artifact", "output-policy"] as const)("refuses a %s pin before dispatch", async (change) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { changedArtifact: change === "artifact" });
        const altered = structuredClone(f.snapshot);
        if (change === "missing") delete (altered.pins as Partial<Snapshot["pins"]>).code;
        if (change === "source") altered.content.code.files = { [modulePath]: source + "\n" };
        if (change === "output-policy") altered.pins.code.declaredOutputsHash = hash;
        await expect(execute(f, altered)).rejects.toThrow(/pin|identity/i);
        expect(f.dispatched).toEqual({ models: [], tools: 0 });
        expect(f.calls).toEqual([]);
      }));

    it.each([
      [{ status: "fallback", reason: "memory_limit" }, "memory_limit"],
      [{ status: "fallback", reason: "cpu_limit" }, "cpu_limit"],
    ] satisfies Array<[CodeRunnerResult, string]>)("traces a limit fallback and withholds the protected tool result", async (shape, reason) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { shape, required: false, allowRaw: true, userContext: false });
        await execute(f);
        expect(f.calls[0]).toEqual({ entry: "shape", fresh: false, input: { tool: "inventory", result: { count: 3 } } });
        expect(JSON.stringify(f.dispatched.models[1])).not.toContain(raw);
        expect(JSON.stringify(f.dispatched.models[1])).toContain(reason);
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({ fallback: { surface: "afterToolResult", path: "fail_closed", reason } }),
        }));
        expect(f.dispatched.tools).toBe(1);
      }));

    it("allows an unshaped result only when the owner would disclose it unchanged", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          shape: { status: "fallback", reason: "memory_limit" }, required: false, allowRaw: true, unredacted: true,
        });
        await execute(f);
        expect(JSON.stringify(f.dispatched.models[1])).toContain('"count":3');
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({
            fallback: { surface: "afterToolResult", path: "unshaped_result", reason: "memory_limit" },
          }),
        }));
        expect(f.dispatched.tools).toBe(1);
      }));

    it("times out a filler, fails closed with the typed error, and withholds the draft", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { never: "fill", wallMs: 75 });
        await expect(execute(f)).rejects.toMatchObject({
          code: "harness_code_hook",
          decision: { surface: "beforeReply", path: "fail_closed", reason: "deadline_exceeded" },
        } satisfies Partial<HarnessCodeHookError>);
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({
            fallback: { surface: "beforeReply", path: "fail_closed", reason: "deadline_exceeded" },
            cancellation: "unconfirmed",
          }),
        }));
        expect(JSON.stringify(f.events)).not.toContain(draft);
      }));

    it("uses only authorized chat on a null selection", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { allowChat: true, fill: { status: "ok", value: null } });
        const result = await execute(f);
        expect(result.text).toBe("Approved ordinary chat");
        expect(result.declaredOutput).toBeUndefined();
        if (mode === "stream") expect(JSON.stringify(result.chunks)).toContain(result.text);
        expect(JSON.stringify(result.chunks)).not.toContain(draft);
      }));

    it("rejects null or invalid and unlisted selections when typed output is required", async () => {
      for (const value of [null, { output: "unlisted", value: [] }, { output: "stock_card", value: { count: "3" } }]) {
        await withTempDir(async (dir) => {
          const f = await fixture(dir, { fill: { status: "ok", value } });
          await expect(execute(f)).rejects.toMatchObject({
            decision: { surface: "beforeReply", path: "fail_closed", reason: "invalid_output" },
          });
        });
      }
    });

    it("treats kind none as a typed null selection with no UI presentation", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { fill: { status: "ok", value: { output: "silent", value: null } } });
        const result = await execute(f);
        expect(result.text).toBe("");
        expect(result.declaredOutput).toEqual({ name: "silent", kind: "none", value: null });
        expect(JSON.stringify(result.chunks)).not.toMatch(/data-declared-output|text-delta/);
      }));

    it("withholds a valid selection when live authorization is lost", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { revokeAfter: "fill", allowChat: true });
        await expect(execute(f)).rejects.toMatchObject({
          decision: { surface: "beforeReply", path: "fail_closed", reason: "authorization_lost" },
        });
      }));

    it("rechecks the owner disclosure decision when delivering a prepared presentation", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { vetoPresentationAtDelivery: true });
        await expect(execute(f)).rejects.toMatchObject({
          decision: { surface: "beforeReply", path: "fail_closed", reason: "authorization_lost" },
        });
      }));

    it("rejects oversized runner output and delivers only the authorized chat fallback", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          allowChat: true,
          fill: { status: "ok", value: { output: "stock_card", value: "x".repeat(2_048) } },
        });
        expect((await execute(f)).text).toBe("Approved ordinary chat");
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({
            fallback: { surface: "beforeReply", path: "chat_message", reason: "result_too_large" },
          }),
        }));
      }));

    it("uses the installed async schema compiler for owner vocabulary", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { compile: "accept", codeTools: mode === "stream" });
        expect((await execute(f)).declaredOutput).toEqual(output);
        expect(f.compiled).toContainEqual(expect.objectContaining({ ownerVocabulary: "inventory-count" }));
        expect(f.validated).toEqual([{ count: 3 }]);
      }));

    it("treats a host schema rejection as invalid output", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { compile: "reject" });
        await expect(execute(f)).rejects.toMatchObject({
          decision: { surface: "beforeReply", path: "fail_closed", reason: "invalid_output" },
        });
        expect(f.validated).toEqual([{ count: 3 }]);
      }));

    it("checks the installed tool disclosure policy on shaped results", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          codeTools: true,
          denyProjectedResult: true,
          shape: { status: "ok", value: { count: 43 } },
        });
        await execute(f);
        expect(f.dispatched.tools).toBe(1);
        expect(JSON.stringify(f.dispatched.models[1])).not.toMatch(/INTERNAL_INVENTORY_NOTE|"count":43/);
        expect(f.events).toContainEqual(expect.objectContaining({
          type: "harness.snapshot.tool_effect",
          metadata: expect.objectContaining({ tool: "inventory", outcome: "denied", stage: "disclosure" }),
        }));
      }));

    it("uses the code-tool profile when the same registry also has a hook profile", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { codeTools: true, noHooks: true });
        const snapshot = await f.registry.codeSnapshot(f.hookContent, f.context);
        expect((await execute(f, snapshot)).text).toBe(draft);
        expect(f.calls).toEqual([]);
      }));

    it("keeps ordinary behavior for a format 2 turn with an empty hook block", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { noHooks: true });
        const result = await execute(f);
        expect(result.text).toBe(draft);
        expect(result.declaredOutput).toBeUndefined();
        expect(f.calls).toEqual([]);
        expect(f.events.some((event) => event.type === "harness.model.responded")).toBe(true);
      }));
  });
}

it("rejects duplicate/fabricated filler choices and missing required shapers during admission", async () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir);
    for (const change of [
      { outputs: [{ file: modulePath, export: "fill", outputs: ["stock_card", "stock_card"] }] },
      { outputs: [{ file: modulePath, export: "fill", outputs: ["absent"] }] },
      { outputs: [
        { file: modulePath, export: "fill", outputs: ["stock_card"] },
        { file: modulePath, export: "fill", outputs: ["silent"] },
      ] },
      { shapers: [] },
    ]) {
      const altered = {
        ...f.hookContent, code: { ...f.hookContent.code, ...change },
      } as unknown as Snapshot["content"];
      await expect(f.codeHooks.snapshot(altered, f.context, { [modulePath]: source })).rejects.toThrow(/filler|shaper/i);
    }
  }));
