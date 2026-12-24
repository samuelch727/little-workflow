import { tool } from "ai";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { CodeFlowTurn } from "../code-flow/types.js";
import { createHarness, createHarnessCodeHooks, type CodeHookHostIO, type ManagedCodeHookAuthority } from "../index.js";
import { createHarnessSnapshotRegistry } from "../execution-snapshot.js";
import { digest, textDigest, type Json } from "../harness-contract-v1/harness.js";
import { localHost } from "../local-host/index.js";
import type { CodeRunner, CodeRunnerResult, CodeSchema, HarnessCodeExecutionSnapshot } from "../reviewer-code-contract.js";
import type { HarnessCodeHookError } from "../reviewer-code-hooks.js";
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type Snapshot = HarnessCodeExecutionSnapshot | HarnessCodeExecutionSnapshot<Record<string, never>>;
type FixtureOptions = {
  required?: boolean;
  allowRaw?: boolean;
  allowChat?: boolean;
  userContext?: boolean;
  unredacted?: boolean;
  fill?: CodeRunnerResult;
  shape?: CodeRunnerResult;
  wallMs?: number;
  omitWall?: boolean;
  never?: "fill" | "shape";
  noHooks?: boolean;
  revokeAfter?: "fill" | "shape";
  changedArtifact?: boolean;
  vetoPresentationAtDelivery?: boolean;
  compile?: "accept" | "reject";
  codeTools?: boolean;
  denyProjectedResult?: boolean;
  turnDeadlineMs?: number;
  managed?: {
    timeoutMs?: number;
    phaseDelayMs?: number;
    failure?: "refusal" | "revocation" | "mismatch";
    onPrepare?: (io: CodeHookHostIO) => Promise<void>;
  };
};

async function fixture(dir: string, options: FixtureOptions = {}) {
  const dispatched = { models: [] as unknown[], tools: 0 };
  const events: HarnessEvent[] = [];
  const calls: Array<{ entry: string; input: Json; fresh: boolean }> = [];
  const runnerDeadlines: number[] = [];
  const handles: Parameters<CodeRunner["run"]>[3][] = [];
  const authorityPhases: Array<{ name: string; signal: AbortSignal }> = [];
  const executions: Array<{ entry: string; remaining: number; signal: AbortSignal }> = [];
  let binding = "fixture_scope";
  const managed = options.managed;
  const observe = (name: string, io: CodeHookHostIO | undefined) => {
    if (!managed) return;
    expect(io?.signal.aborted).toBe(false);
    expect(io!.deadlineAtMs).toBeGreaterThan(Date.now());
    authorityPhases.push({ name, signal: io!.signal });
  };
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
    turnLimits: { maxSteps: 4, ...(options.turnDeadlineMs === undefined ? {} : { deadlineMs: options.turnDeadlineMs }) },
    tools: {
      inventory: { tool: inventory, implementationHash: hash, effect: "read" },
      hidden: { tool: hidden, implementationHash: hash, effect: "read" },
    },
    envelope: {
      allowedTools: ["inventory", "hidden"], requiredTools: [], defaultTools: ["inventory"],
      ownerRules: "Synthetic read-only inventory.",
    },
    ...(managed ? {
      capabilities: {
        installation: hash,
        authorize(context) {
          observe("capabilities.authorize", { signal: context.signal!, deadlineAtMs: context.deadlineAtMs! });
          return binding;
        },
      },
      assertCurrent: (_snapshot, io) => observe("registry.assertCurrent", io),
    } : {}),
    ...(options.codeTools || managed ? {
      code: {
        runner: {
          run: async () => ({ status: "fallback", reason: "runner_unavailable" }),
          runFormat3: async () => ({ status: "fallback", reason: "runner_unavailable" }),
        },
        format3: { toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash } },
        loadArtifacts: () => ({}),
        toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash },
        policy: { capabilityPolicyHash: hash, fallbackPolicyHash: hash, flowPolicyHash: hash, limitsPolicyHash: hash },
        callableTools: [],
        limits: { cpuMs: 10, memoryBytes: 10_000, outputBytes: 1_024 },
        assertCurrent: (_scope, io) => observe("code.assertCurrent", io),
        authorize: (_scope, access, io) => {
          observe(`code.authorize.${access.phase}`, io);
          if (access.phase !== "disclose" || !access.value || typeof access.value !== "object" ||
              Array.isArray(access.value) || access.value.count !== 43) return true;
          if (managed?.failure === "mismatch") binding = "another_scope";
          return !options.denyProjectedResult;
        },
        mode: () => "live",
        classify: () => "read",
        compileSchema,
      },
    } : {}),
  });
  const run = (fresh: boolean): CodeRunner => ({
    async run(_bundle, { export: entry }, input, io, limits) {
      calls.push({ entry, input, fresh });
      runnerDeadlines.push(limits.deadlineAtMs);
      handles.push(io);
      expect(Object.hasOwn(io, "agents")).toBe(false);
      expect(await io.callTool("inventory", {})).toEqual({ status: "error", reason: "denied" });
      if (options.never === entry) return new Promise(() => {});
      if (options.revokeAfter === entry) revoked = true;
      if (entry === "shape") return options.shape ?? { status: "ok", value: { count: 3 } };
      return options.fill ?? { status: "ok", value: { output: "stock_card", value: { count: 3 } } };
    },
  });
  const managedAuthority: ManagedCodeHookAuthority = {
    timeoutMs: managed?.timeoutMs ?? 2_500,
    async prepareRun({ entry, fresh }, io) {
      observe(`prepare.${entry.export}`, io);
      if (entry.export === "shape") {
        await managed?.onPrepare?.(io);
        if (managed?.failure === "refusal") throw new Error("Synthetic authority refused.");
        if (managed?.phaseDelayMs) await delay(managed.phaseDelayMs, undefined, { signal: io.signal });
      }
      const runner = run(fresh);
      return {
        run(bundle, entry, input, permissions, limits, signal) {
          executions.push({ entry: entry.export, remaining: limits.deadlineAtMs - Date.now(), signal });
          return runner.run(bundle, entry, input, permissions, limits);
        },
        async assertCurrent(io) {
          observe(`confirm.${entry.export}`, io);
          if (entry.export !== "shape") return;
          if (managed?.phaseDelayMs) await delay(managed.phaseDelayMs, undefined, { signal: io.signal });
          if (managed?.failure === "revocation") throw new Error("Synthetic authority revoked.");
        },
      };
    },
  };
  const codeHooks = createHarnessCodeHooks(registry, {
    ...(managed ? { managedAuthority } : { runner: run(false), createFreshRunner: () => run(true) }),
    limits: { cpuMs: 10, memoryBytes: 10_000, outputBytes: 1_024,
      ...(options.omitWall ? {} : { wallMs: options.wallMs ?? 1_000 }) },
    toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash },
    format3Toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash },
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
    loadModules: (_hash, io) => {
      observe("loadModules", io);
      return options.noHooks ? {} : { [modulePath]: options.changedArtifact ? source + "\n" : source };
    },
    assertCurrent: (_snapshot, _sessionId, io) => {
      observe("hooks.assertCurrent", io);
      if (revoked) throw new Error("Synthetic authority expired");
    },
  });
  const content = registry.admit({ harnessFormat: 1, files: {}, system: "Summarize inventory." }).content;
  const context = { model, ...(registry.capabilityPins ?? { toolState: hash, memorySnapshot: hash }) };
  const hookContent = {
    ...content,
    harnessFormat: 3 as const,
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
    dispatched, messages, compiled, validated, authorityPhases, executions, runnerDeadlines,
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
  async function execute(f: Awaited<ReturnType<typeof fixture>>, snapshot: Snapshot = f.snapshot, codeFlow?: CodeFlowTurn, abortSignal?: AbortSignal) {
    const options = {
      harness: f.harness, executionSnapshot: snapshot, messages: f.messages,
      ...(codeFlow === undefined ? {} : { codeFlow }),
      ...(abortSignal === undefined ? {} : { abortSignal }),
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
    it.each([false, true])("keeps the archived format 2 hook policy with a code tool catalog %s", codeTools =>
      withTempDir(async dir => {
        const file = codeTools ? "legacy-format2-hook-with-catalog.json" : "legacy-format2-hook.json";
        const archived = JSON.parse(await readFile(new URL(`./fixtures/${file}`, import.meta.url), "utf8")) as HarnessCodeExecutionSnapshot<Record<string, never>>;
        const f = await fixture(dir, { codeTools, omitWall: true });
        expect(f.snapshot.pins.code.policyHash).not.toBe(archived.pins.code.policyHash);
        expect(f.codeHooks.matchesSnapshot(archived)).toBe(true);
        const stricter = await fixture(dir, { codeTools, wallMs: 500 });
        expect(stricter.codeHooks.matchesSnapshot(archived)).toBe(false);
        const { warnings, executionHash: _hash, ...identity } = archived;
        expect(digest(identity)).toBe(archived.executionHash);

        for (const code of [
          { ...archived.pins.code, policyHash: textDigest("unknown policy") },
          { ...archived.pins.code, files: { [modulePath]: { sourceHash: textDigest(source), artifactHash: hash } } },
        ]) {
          const forged = { ...identity, pins: { ...identity.pins, code } };
          await expect(execute(f, { ...forged, warnings, executionHash: digest(forged) })).rejects.toThrow(/pin|identity/i);
        }
        expect(f.dispatched).toEqual({ models: [], tools: 0 });
        expect(f.calls).toEqual([]);

        const modules = { [modulePath]: source };
        const regular = await f.codeHooks.snapshot(archived.content, f.context, modules, archived.warnings);
        expect(regular.content).toEqual(archived.content);
        expect(regular.pins.code.bundleHash).toBe(archived.pins.code.bundleHash);
        expect(regular.format).toBe(2);
        const fixed = await fixture(dir, { codeTools, wallMs: 1_000 });
        const rebuilt = await fixed.codeHooks.snapshot(archived.content, fixed.context, modules, archived.warnings);
        if (!codeTools) expect(rebuilt).toEqual(archived);
        const mounted = await fixture(dir, { codeTools, omitWall: true });
        expect((await execute(mounted, regular)).declaredOutput).toEqual(output);
        expect(mounted.calls.map(({ entry }) => entry)).toEqual(["shape", "fill"]);

        const started = Date.now();
        expect((await execute(f, archived)).declaredOutput).toEqual(output);
        expect(f.calls.map(({ entry }) => entry)).toEqual(["shape", "fill"]);
        for (const deadline of f.runnerDeadlines) {
          expect(deadline).toBeGreaterThanOrEqual(started + 1_000);
          expect(deadline).toBeLessThanOrEqual(Date.now() + 1_000);
        }
        expect(f.events.filter(event => event.type === "harness.snapshot.hook").map(event => event.metadata))
          .toEqual(["afterToolResult", "beforeReply"].map(surface => expect.objectContaining({
            executionHash: archived.executionHash, outcome: "applied", surface,
          })));
      }));

    it("enforces the archived one-second hook wall even when the runner does not return", () =>
      withTempDir(async dir => {
        const archived = JSON.parse(await readFile(new URL("./fixtures/legacy-format2-hook.json", import.meta.url), "utf8")) as Snapshot;
        const f = await fixture(dir, { omitWall: true, never: "fill" });
        await expect(execute(f, archived)).rejects.toMatchObject({
          code: "harness_code_hook",
          decision: { surface: "beforeReply", path: "fail_closed", reason: "deadline_exceeded" },
        } satisfies Partial<HarnessCodeHookError>);
        expect(JSON.stringify(f.events)).not.toContain(draft);
      }));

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
        if (mode === "stream") {
          const models = f.events.filter(event => event.type === "harness.model.responded");
          expect(models).toHaveLength(2);
          expect(new Set(models.map(event => event.occurrenceId)).size).toBe(2);
          for (const event of models) {
            expect(event.metadata).toHaveProperty("usage");
            expect(event.metadata).not.toHaveProperty("text");
            expect(event.metadata).not.toHaveProperty("toolCalls");
          }
          const tool = f.events.filter(event => event.type === "harness.tool_call.succeeded");
          expect(tool).toHaveLength(1);
          expect(tool[0]?.metadata).not.toHaveProperty("output");
        }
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

    it("keeps ordinary behavior for a format 3 turn with an empty hook block", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { noHooks: true });
        const result = await execute(f);
        expect(result.text).toBe(draft);
        expect(result.declaredOutput).toBeUndefined();
        expect(f.calls).toEqual([]);
        expect(f.events.some((event) => event.type === "harness.model.responded")).toBe(true);
      }));
  });

  describe(`managed hook authority in ${mode}`, () => {
    it.each([false, true])("defaults hooks to ten minutes with managed authority %s", managed => withTempDir(async dir => {
      const profile = managed ? { managed: {} } : {};
      const f = await fixture(dir, { ...profile, omitWall: true });
      const started = Date.now();
      expect((await execute(f)).declaredOutput).toEqual(output);
      expect(f.calls.map(({ entry }) => entry)).toEqual(["shape", "fill"]);
      for (const deadline of f.runnerDeadlines) {
        expect(deadline).toBeGreaterThanOrEqual(started + 600_000);
        expect(deadline).toBeLessThanOrEqual(Date.now() + 600_000);
      }
      await expect(fixture(dir, { ...profile, wallMs: 600_001 })).rejects.toThrow("/limits/wallMs");
    }));

    it("keeps the developer turn deadline for standalone hooks", () => withTempDir(async dir => {
      const f = await fixture(dir, { omitWall: true, turnDeadlineMs: 2_000 });
      const started = Date.now();
      expect((await execute(f)).declaredOutput).toEqual(output);
      expect(f.runnerDeadlines).toHaveLength(2);
      for (const deadline of f.runnerDeadlines) {
        expect(deadline).toBeGreaterThanOrEqual(started + 2_000);
        expect(deadline).toBeLessThanOrEqual(Date.now() + 2_000);
      }
    }));

    it.each([75, 1_500])("allows %i ms before and after code without lending the authority budget", async (phaseDelayMs) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          managed: { phaseDelayMs }, turnDeadlineMs: 10_000, shape: { status: "ok", value: { count: 43 } },
        });
        expect((await execute(f)).declaredOutput).toEqual(output);
        expect(JSON.stringify(f.dispatched.models[1])).toContain('"count":43');
        expect(JSON.stringify(f.dispatched.models)).not.toContain(raw);
        expect(f.calls[0]).toMatchObject({ entry: "shape", fresh: true });
        const phases = f.authorityPhases.map(({ name }) => name);
        expect(phases).toEqual(expect.arrayContaining([
          "loadModules", "hooks.assertCurrent", "registry.assertCurrent", "capabilities.authorize",
          "code.assertCurrent", "code.authorize.expose", "code.authorize.invoke", "code.authorize.disclose",
          "prepare.shape", "confirm.shape",
        ]));
        expect(phases.slice(phases.indexOf("confirm.shape") + 1)).toContain("code.authorize.disclose");
        expect(f.authorityPhases.every(({ signal }) => signal.aborted)).toBe(true);
        expect(f.executions.map(({ entry }) => entry)).toEqual(["shape", "fill"]);
        for (const { remaining, signal } of f.executions) {
          expect(remaining).toBeGreaterThan(0);
          expect(remaining).toBeLessThanOrEqual(1_000);
          expect(signal.aborted).toBe(true);
          expect(f.authorityPhases.some(phase => phase.signal === signal)).toBe(false);
        }
      }));

    it.each([
      { failure: "refusal", ran: false, reason: "authorization_lost" },
      { failure: "revocation", ran: true, reason: "authorization_lost" },
      { failure: "malformed", ran: true, reason: "invalid_output" },
    ] as const)("withholds a result on $failure", async ({ failure, ran, reason }) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          managed: failure === "malformed" ? {} : { failure },
          ...(failure === "malformed" ? {} : { required: false, allowRaw: true, unredacted: true }),
          shape: failure === "malformed"
            ? { status: "ok", value: { count: 43 }, unexpected: true } as CodeRunnerResult
            : { status: "ok", value: { count: 43 } },
        });
        await execute(f);
        expect(f.calls.some(({ entry }) => entry === "shape")).toBe(ran);
        expect(JSON.stringify(f.dispatched.models)).not.toMatch(/INTERNAL_INVENTORY_NOTE|"count":(?:3|43)/);
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({ fallback: { surface: "afterToolResult", path: "fail_closed", reason } }),
        }));
      }));

    it("rereads the exact binding after the shaped disclosure check", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          managed: { failure: "mismatch" }, shape: { status: "ok", value: { count: 43 } },
        });
        await expect(execute(f)).rejects.toMatchObject({ code: "harness_code_hook" });
        expect(f.calls[0]?.entry).toBe("shape");
        expect(f.dispatched.models).toHaveLength(1);
        expect(JSON.stringify(f.events)).not.toMatch(/INTERNAL_INVENTORY_NOTE|"count":43/);
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({
            fallback: { surface: "afterToolResult", path: "fail_closed", reason: "authorization_lost" },
          }),
        }));
      }));

    it("gives a phase what the turn has left when the host allows more", async () =>
      withTempDir(async (dir) => {
        const allowed: number[] = [];
        const f = await fixture(dir, {
          managed: { timeoutMs: 3_600_000, onPrepare: async (io) => { allowed.push(io.deadlineAtMs - Date.now()); } },
          turnDeadlineMs: 30_000, shape: { status: "ok", value: { count: 43 } },
        });
        expect((await execute(f)).declaredOutput).toEqual(output);
        expect(allowed).toHaveLength(1);
        expect(allowed[0]).toBeGreaterThan(10_000);
        expect(allowed[0]).toBeLessThanOrEqual(30_000);
      }));

    it("abandons late authorization after its phase deadline", async () =>
      withTempDir(async (dir) => {
        const late = deferred<void>();
        const f = await fixture(dir, { managed: { timeoutMs: 75, onPrepare: () => late.promise } });
        await execute(f);
        const phase = f.authorityPhases.find(({ name }) => name === "prepare.shape");
        expect(phase?.signal.aborted).toBe(true);
        late.resolve();
        await delay(0);
        expect(f.calls.some(({ entry }) => entry === "shape")).toBe(false);
        expect(JSON.stringify(f.dispatched.models)).not.toMatch(/INTERNAL_INVENTORY_NOTE|"count":3/);
      }));

    it("cancels a running hook at its installed one-second wall", async () =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, { managed: {}, never: "shape" });
        await execute(f);
        const shape = f.executions.find(({ entry }) => entry === "shape");
        expect(shape?.signal.aborted).toBe(true);
        expect(await f.handles[0]!.callTool("inventory", {})).toEqual({ status: "error", reason: "expired" });
        expect(JSON.stringify(f.dispatched.models)).not.toMatch(/INTERNAL_INVENTORY_NOTE|"count":3/);
        expect(f.events).toContainEqual(expect.objectContaining({
          metadata: expect.objectContaining({
            fallback: { surface: "afterToolResult", path: "fail_closed", reason: "deadline_exceeded" },
            cancellation: "unconfirmed",
          }),
        }));
      }));

    it.each(["caller", "turn deadline"] as const)("stops pending host I/O on %s cancellation", async (cancel) =>
      withTempDir(async (dir) => {
        const controller = new AbortController();
        const pending = deferred<CodeHookHostIO>();
        const f = await fixture(dir, {
          ...(cancel === "turn deadline" ? { turnDeadlineMs: 700 } : {}),
          managed: {
            async onPrepare(io) {
              pending.resolve(io);
              await delay(10_000, undefined, { signal: io.signal });
            },
          },
        });
        const ended = expect(execute(f, f.snapshot, undefined, controller.signal)).rejects.toBeDefined();
        const io = await pending.promise;
        if (cancel === "caller") controller.abort(new Error("Synthetic turn cancellation."));
        else expect(io.deadlineAtMs - Date.now()).toBeLessThanOrEqual(700);
        await ended;
        expect(io.signal.aborted).toBe(true);
        expect(f.dispatched.models).toHaveLength(1);
        expect(f.executions).toEqual([]);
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
      } as unknown as Parameters<typeof f.codeHooks.snapshot>[0];
      await expect(f.codeHooks.snapshot(altered, f.context, { [modulePath]: source })).rejects.toThrow(/filler|shaper/i);
    }
  }));
