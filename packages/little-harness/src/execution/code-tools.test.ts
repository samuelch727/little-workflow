import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import {
  createHarnessSnapshotRegistry,
  type CodeToolInstallation,
  type CodeToolSnapshot,
  type ManagedCodeToolAuthority,
} from "../execution-snapshot.js";
import { digest, textDigest } from "../harness-contract-v1/harness.js";
import { localHost } from "../local-host/index.js";
import { toolContent } from "../tool-content.js";
import type { LegacyCodeIO, CodeRunner, CodeRunnerResult } from "../reviewer-code-contract.js";
import { legacyCodeToolSnapshot } from "../test/legacy-code-tool-snapshot.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessEvent } from "../types.js";
import { generateHarness } from "./generate-harness.js";
import { streamHarness } from "./stream-harness.js";

const hash = digest("synthetic installation");
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const schema = {
  type: "object",
  properties: { item: { type: "string" } },
  required: ["item"],
  additionalProperties: false,
};
const source = "export async function tidy(input: unknown) { return input; }\n";
const artifact = "export async function tidy(input) { return input; }\n";
const request = {
  harnessFormat: 2 as const,
  files: {},
  code: {
    files: { "tools/tidy.ts": source },
    tools: [
      {
        name: "tidy",
        description: "Summarize a synthetic item.",
        file: "tools/tidy.ts",
        export: "tidy",
        inputSchema: schema,
        outputSchema: schema,
        calls: ["read_item"],
        hides: ["read_item"],
      },
    ],
    shapers: [],
    outputs: [],
  },
} as const;

type Scenario = {
  run?: CodeRunner["run"];
  modelTool?: string | false;
  hidden?: boolean;
  disabled?: boolean;
  effect?: "read" | "write" | "unknown";
  mode?: Awaited<ReturnType<CodeToolInstallation["mode"]>>;
  classify?: Awaited<ReturnType<CodeToolInstallation["classify"]>>;
  authorize?: CodeToolInstallation["authorize"];
  cancel?: CodeToolInstallation["cancel"];
  wallMs?: number;
  turnDeadline?: number;
  maxToolCallsPerTurn?: number;
  required?: boolean;
  /** What the raw tool returns, in place of its synthetic result. */
  rawResult?: () => unknown;
};

async function fixture(dir: string, scenario: Scenario = {}) {
  const calls: string[] = [];
  const events: HarnessEvent[] = [];
  let revoked = false;
  let modules: Record<string, string> = { "tools/tidy.ts": artifact };
  const run = vi.fn<CodeRunner["run"]>(
    scenario.run ??
      (async (_bundle, _entry, args, io) => {
        const result = await io.callTool("read_item", args);
        return result.status === "ok" ? result : { status: "fallback", reason: "tool_denied" };
      }),
  );
  const effects = vi.fn(async (): Promise<any> => scenario.rawResult?.() ?? { item: "synthetic host result" });
  const stub = vi.fn(async () => ({ item: "synthetic recorded result" }));
  const eventsForModel = (input: unknown) => {
    const prior = JSON.stringify(input);
    const first = !prior.includes('"role":"tool"');
    calls.push(prior);
    const wanted = scenario.modelTool ?? "tidy";
    if (first && wanted)
      return {
        type: "tool-call" as const,
        toolName: wanted,
        toolCallId: "t1",
        input: '{"item":"synthetic input"}',
      };
    return { type: "text" as const, text: "done" };
  };
  const model = new MockLanguageModelV3({
    provider: "synthetic",
    modelId: "snapshot-code",
    doGenerate: async (input) => {
      const content = eventsForModel(input);
      const reason = content.type === "text" ? "stop" : "tool-calls";
      return { content: [content], finishReason: { unified: reason, raw: reason }, usage, warnings: [] };
    },
    doStream: async (input) => {
      const content = eventsForModel(input);
      const reason = content.type === "text" ? "stop" : "tool-calls";
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (content.type === "tool-call") controller.enqueue(content);
            else {
              controller.enqueue({ type: "text-start", id: "text" });
              controller.enqueue({ type: "text-delta", id: "text", delta: content.text });
              controller.enqueue({ type: "text-end", id: "text" });
            }
            controller.enqueue({
              type: "finish",
              finishReason: { unified: reason, raw: reason },
              usage,
            });
            controller.close();
          },
        }),
      };
    },
  });
  const itemSchema = z.object({ item: z.string() }).strict();
  const readItem = tool({
    description: "Read a synthetic item.",
    inputSchema: itemSchema,
    ...(scenario.rawResult ? {} : { outputSchema: itemSchema }),
    execute: effects,
  });
  const turnLimits = {
    maxSteps: 4,
    ...(scenario.turnDeadline ? { deadlineMs: scenario.turnDeadline } : {}),
  };
  const loadArtifacts = vi.fn<CodeToolInstallation["loadArtifacts"]>((files) =>
    Object.keys(files).length ? modules : {},
  );
  const registryOptions = {
    runtime: hash,
    turnLimits,
    envelope: {
      allowedTools: ["read_item"],
      defaultTools: ["read_item"],
      ...(scenario.required ? { requiredTools: ["read_item"] } : {}),
    },
    tools: {
      read_item: { tool: readItem, implementationHash: hash, effect: scenario.effect ?? "read" },
    },
    code: {
      runner: {
        run,
        runFormat3: (bundle, entry, input, broker, limits) => run(bundle, entry, input, {
          callTool: (name, args) => broker({ kind: "callTool", position: "c0", name, args }) as ReturnType<LegacyCodeIO["callTool"]>,
        }, limits),
      },
      format3: { toolchain: { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash } },
      loadArtifacts,
      toolchain: {
        compilerHash: hash,
        compilerOptionsHash: hash,
        runnerAbiHash: hash,
        typesModuleHash: hash,
      },
      policy: {
        capabilityPolicyHash: hash,
        fallbackPolicyHash: hash,
        flowPolicyHash: hash,
        limitsPolicyHash: hash,
      },
      callableTools: ["read_item"],
      fallbackTools: { tidy: "read_item" },
      limits: { cpuMs: 20, memoryBytes: 1_048_576, outputBytes: 1024, wallMs: scenario.wallMs ?? 1000 },
      assertCurrent: ({ sessionId }) => {
        expect(sessionId).toBeTruthy();
        if (revoked) throw new Error("synthetic authorization lost");
      },
      authorize: scenario.authorize ?? (() => true),
      mode: () => scenario.mode ?? "live",
      classify: () => scenario.classify ?? "read",
      stub,
      compileSchema: (value) => {
        if (digest(value) !== digest(schema)) throw new Error("unsupported synthetic schema");
        return (input) => itemSchema.safeParse(input).success;
      },
      ...(scenario.cancel ? { cancel: scenario.cancel } : {}),
    },
  } satisfies Parameters<typeof createHarnessSnapshotRegistry>[0];
  const registry = await createHarnessSnapshotRegistry(registryOptions);
  const makeHarness = (executionRegistry: typeof registry) =>
    createHarness({
      host: localHost({ dataDir: dir }),
      model,
      tools: { read_item: readItem },
      executionRegistry,
      runtime: { bash: false },
      turnLimits,
      ...(scenario.maxToolCallsPerTurn
        ? { workflowBudgets: { maxToolCallsPerTurn: scenario.maxToolCallsPerTurn } }
        : {}),
      onEvent: (event) => {
        events.push(event);
      },
    });
  const harness = makeHarness(registry);
  const context = { model, toolState: hash, memorySnapshot: hash };
  const snapshot = await legacyCodeToolSnapshot(registry, context, {
      ...request,
      ...(scenario.disabled ? { tools: { read_item: { enabled: false } } } : {}),
      code: {
        ...request.code,
        tools: request.code.tools.map((definition) => ({
          ...definition,
          ...(scenario.hidden === false ? { hides: [] } : {}),
        })),
      },
  });
  return {
    registry,
    registryOptions,
    makeHarness,
    loadArtifacts,
    context,
    harness,
    snapshot,
    calls,
    effects,
    run,
    events,
    stub,
    revoke: () => {
      revoked = true;
    },
    replaceArtifacts: (next: Record<string, string>) => {
      modules = next;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const closed = (reason: Extract<CodeRunnerResult, { status: "fallback" }>["reason"]) =>
  JSON.stringify({ status: "fallback", decision: { surface: "tool", path: "fail_closed", reason } });

async function streamText(options: Parameters<typeof streamHarness>[0]) {
  const stream = streamHarness(options);
  const [text] = await Promise.all([stream.text, stream.finished]);
  return text;
}

function testTurn(
  f: Fixture,
  style: "generate" | "stream",
  executionSnapshot: CodeToolSnapshot = f.snapshot,
  session = style as string,
) {
  const options = { harness: f.harness, session, prompt: "A synthetic item", executionSnapshot };
  if (style === "generate")
    return generateHarness(options).then((result) => result.status === "completed" && result.text);
  return streamText(options);
}

describe.each(["generate", "stream"] as const)("%s code snapshot", (style) => {
  it.each([false, true])("defaults code tools to ten minutes with managed capabilities %s", managed =>
    withTempDir(async dir => {
      const f = await fixture(dir);
      const { wallMs: _wall, ...resources } = f.registryOptions.code.limits;
      const code = { ...f.registryOptions.code, limits: resources };
      const options = { ...f.registryOptions, code,
        ...(managed ? { capabilities: { installation: hash, authorize: () => "synthetic_scope" } } : {}) };
      const registry = await createHarnessSnapshotRegistry(options);
      const snapshot = await registry.codeSnapshot(await registry.admitCode({ ...request, harnessFormat: 3 }), { ...f.context, ...registry.capabilityPins });
      if (managed) {
        const { warnings, executionHash: _hash, ...identity } = snapshot;
        const forged = { ...identity, pins: { ...identity.pins, code: f.snapshot.pins.code } };
        await expect(registry.verifyCode({ ...forged, warnings, executionHash: digest(forged) }, f.context.model, style))
          .rejects.toThrow("pin");
      }
      const started = Date.now();
      expect(await testTurn({ ...f, harness: f.makeHarness(registry) }, style, snapshot)).toBe("done");
      const deadline = f.run.mock.calls[0]![4].deadlineAtMs;
      expect(deadline).toBeGreaterThanOrEqual(started + 600_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 600_000);
      await expect(createHarnessSnapshotRegistry({ ...options, code: { ...code, limits: { ...resources, wallMs: 600_001 } } }))
        .rejects.toThrow("/codeLimits/wallMs");
    }));

  it("verifies an archived format 2 policy and expires its runner after one second", () =>
    withTempDir(async dir => {
      const archived = JSON.parse(await readFile(new URL("./fixtures/legacy-format2-code-tool.json", import.meta.url), "utf8")) as CodeToolSnapshot;
      const cancel = vi.fn();
      const f = await fixture(dir, { cancel, run: () => new Promise(() => {}) });
      // The historical omitted default produced the same identity as an explicit one-second wall.
      const rebuilt = await f.registry.codeSnapshot(archived.content, f.context, archived.warnings);
      expect(rebuilt).toEqual(archived);
      expect(f.snapshot).toEqual(archived);
      const { wallMs: _wall, ...limits } = f.registryOptions.code.limits;
      const code = { ...f.registryOptions.code, limits };
      const registry = await createHarnessSnapshotRegistry({ ...f.registryOptions, code });
      const fresh = await registry.codeSnapshot(await registry.admitCode({ ...request, harnessFormat: 3 }), f.context);
      expect(fresh.pins.code.policyHash).not.toBe(archived.pins.code.policyHash);
      expect((await registry.verifyCode(fresh, f.context.model, style)).installation.limits.wallMs).toBe(600_000);

      const { warnings, executionHash: _hash, ...identity } = archived;
      for (const code of [
        { ...archived.pins.code, policyHash: textDigest("unknown policy") },
        { ...archived.pins.code, files: { "tools/tidy.ts": { sourceHash: textDigest(source), artifactHash: hash } } },
      ]) {
        const forged = { ...identity, pins: { ...identity.pins, code } };
        await expect(registry.verifyCode({ ...forged, warnings, executionHash: digest(forged) }, f.context.model, style))
          .rejects.toThrow(/pin|artifact/i);
      }
      const stricter = await createHarnessSnapshotRegistry({ ...f.registryOptions, code: { ...code, limits: { ...limits, wallMs: 500 } } });
      await expect(stricter.verifyCode(archived, f.context.model, style)).rejects.toThrow("pin");

      const verified = await registry.verifyCode(archived, f.context.model, style);
      expect(verified.snapshot).toEqual(archived);
      expect(verified.installation.limits.wallMs).toBe(1_000);
      const started = Date.now();
      expect(await testTurn({ ...f, harness: f.makeHarness(registry) }, style, archived)).toBe("done");
      const call = f.run.mock.calls[0]!;
      expect(call[4].deadlineAtMs).toBeGreaterThanOrEqual(started + 1_000);
      expect(Date.now()).toBeGreaterThanOrEqual(call[4].deadlineAtMs);
      expect(f.calls[1]).toContain(closed("deadline_exceeded"));
      expect(cancel).toHaveBeenCalledExactlyOnceWith(call[3]);
      expect(f.effects).not.toHaveBeenCalled();

      f.revoke();
      await expect(registry.verifyCode(archived, f.context.model, style)).rejects.toThrow("authorization lost");
    }));

  it("uses separate managed authority phases and retains the runner deadline", () => withTempDir(async dir => {
    const f = await fixture(dir, { wallMs: 150 });
    const confirm = vi.fn(async ({ signal }: { signal: AbortSignal }) => { await delay(175, undefined, { signal }); });
    const close = vi.fn();
    const prepareRun = vi.fn<ManagedCodeToolAuthority["prepareRun"]>(async ({ tool }, io) => {
      expect(tool).toBe("tidy");
      await delay(175, undefined, { signal: io.signal });
      return {
        async run(input, broker, limits, signal) {
          expect(limits.deadlineAtMs - Date.now()).toBeGreaterThan(0);
          expect(limits.deadlineAtMs - Date.now()).toBeLessThanOrEqual(150);
          signal.throwIfAborted();
          const result = await broker.callTool("read_item", input);
          return result.status === "ok" ? result : { status: "fallback", reason: "tool_denied" };
        },
        assertCurrent: confirm,
        close,
      };
    });
    const { fallbackTools: _fallback, ...code } = f.registryOptions.code;
    const registry = await createHarnessSnapshotRegistry({ ...f.registryOptions,
      capabilities: { installation: hash, authorize: () => "synthetic_scope" },
      code: { ...code, managedToolAuthority: { timeoutMs: 1_000, prepareRun } },
    });
    const snapshot = await legacyCodeToolSnapshot(registry, { ...f.context, ...registry.capabilityPins! }, request);
    expect(await testTurn({ ...f, harness: f.makeHarness(registry) }, style, snapshot)).toBe("done");
    expect(f.effects).toHaveBeenCalledTimes(1);
    expect(f.calls[1]).toContain("synthetic host result");
    expect(f.run).not.toHaveBeenCalled();
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  }));

  it("pins source and artifact bytes and routes hidden tools only through the authorized handle", () =>
    withTempDir(async (dir) => {
      let retained: LegacyCodeIO | undefined;
      const f = await fixture(dir, {
        run: async (_bundle, _entry, input, io) => {
          retained = io;
          expect(await io.callTool("load_skill", { name: "fill" })).toEqual({
            status: "error",
            reason: "denied",
          });
          const result = await io.callTool("read_item", input);
          return result.status === "ok" ? result : { status: "fallback", reason: "tool_denied" };
        },
      });
      expect(await testTurn(f, style)).toBe("done");
      expect(f.calls[0]).toContain('"name":"tidy"');
      expect(f.calls[0]).not.toContain('"name":"read_item"');
      expect(f.calls[1]).toContain("synthetic host result");
      expect(f.effects).toHaveBeenCalledTimes(1);
      expect(await retained!.callTool("read_item", { item: "late" })).toEqual({
        status: "error",
        reason: "expired",
      });
      expect(f.snapshot.pins.code.files["tools/tidy.ts"]).toEqual({
        sourceHash: textDigest(source),
        artifactHash: textDigest(artifact),
      });
      const { warnings, executionHash, ...identity } = f.snapshot;
      expect(executionHash).toBe(digest(identity));
      expect(f.run.mock.calls[0]?.[0].hash).toBe(f.snapshot.pins.code.bundleHash);
      const runs = f.events.filter((event) => event.type === "harness.snapshot.code_run");
      expect(runs.map((event) => event.metadata)).toEqual([
        {
          bundleHash: f.snapshot.pins.code.bundleHash,
          durationMs: expect.any(Number),
          outcome: "ok",
        },
      ]);
    }));

  it("binds format 2 capability pins to the installation even when the raw tool catalog is identical", () =>
    withTempDir(async (dir) => {
      const f = await fixture(dir);
      const authorize = vi.fn(() => "synthetic_scope");
      const registry = await createHarnessSnapshotRegistry({
        ...f.registryOptions,
        capabilities: { installation: hash, authorize },
      });
      const harness = f.makeHarness(registry);
      f.loadArtifacts.mockClear();
      await expect(registry.codeSnapshot({ ...f.snapshot.content, harnessFormat: 3, code: { ...request.code } }, f.context)).rejects.toThrow(/capability pins/i);
      await expect(testTurn({ ...f, harness }, style)).rejects.toThrow(/capability pins/i);
      const content = await registry.admitCode({ ...request, harnessFormat: 3 });
      const snapshot = await registry.codeSnapshot(content, { ...f.context, ...registry.capabilityPins! });
      f.loadArtifacts.mockClear();
      await expect(testTurn(f, style, snapshot)).rejects.toThrow(/policyHash/);
      expect(authorize).not.toHaveBeenCalled();
      expect(f.loadArtifacts).not.toHaveBeenCalled();
      expect(f.run).not.toHaveBeenCalled();
      expect(f.effects).not.toHaveBeenCalled();
      expect(f.calls).toEqual([]);
    }));

  it.each(["missing", "changed source", "changed artifact", "missing artifact"] as const)(
    "refuses a %s pin before model or effect dispatch",
    (alteration) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir);
        const pin = structuredClone(f.snapshot);
        if (alteration === "missing") Reflect.deleteProperty(pin.pins, "code");
        if (alteration === "changed source") {
          (pin.content.code.files as Record<string, string>)["tools/tidy.ts"] += "\n";
          const { warnings, executionHash, ...identity } = pin;
          pin.executionHash = digest(identity);
        }
        if (alteration === "changed artifact") f.replaceArtifacts({ "tools/tidy.ts": artifact + "\n" });
        if (alteration === "missing artifact") f.replaceArtifacts({});
        await expect(testTurn(f, style, pin)).rejects.toThrow(/pin|artifact/i);
        expect(f.calls).toEqual([]);
        expect(f.run).not.toHaveBeenCalled();
        expect(f.effects).not.toHaveBeenCalled();
      }),
  );

  it.each(["cpu_limit", "memory_limit", "resource_limit", "deadline_exceeded"] as const)(
    "routes %s as a typed fallback while keeping the hidden raw tool unavailable",
    (reason) =>
      withTempDir(async (dir) => {
        const f = await fixture(dir, {
          run: async () =>
            reason === "deadline_exceeded"
              ? { status: "fallback", reason, cancellation: "unconfirmed" }
              : { status: "fallback", reason },
        });
        expect(await testTurn(f, style)).toBe("done");
        expect(f.calls[1]).toContain(closed(reason));
        expect(f.effects).not.toHaveBeenCalled();
        expect(f.events.find((event) => event.type === "harness.snapshot.code_run")?.metadata).toEqual({
          bundleHash: f.snapshot.pins.code.bundleHash,
          durationMs: expect.any(Number),
          outcome: "fallback",
          reason,
        });
      }),
  );

  it("enforces the host wall window and closes a pending broker handle", () =>
    withTempDir(async (dir) => {
      let retained: LegacyCodeIO | undefined;
      const cancel = vi.fn();
      const f = await fixture(dir, {
        wallMs: 40,
        cancel,
        run: async (_bundle, _entry, _input, io) => {
          retained = io;
          return new Promise(() => {});
        },
      });
      expect(await testTurn(f, style)).toBe("done");
      expect(f.calls[1]).toContain(closed("deadline_exceeded"));
      expect(cancel).toHaveBeenCalledExactlyOnceWith(retained);
      expect(await retained!.callTool("read_item", { item: "late" })).toEqual({
        status: "error",
        reason: "expired",
      });
      expect(f.effects).not.toHaveBeenCalled();
    }));

  it("preserves a no-code turn and its native catalog", () =>
    withTempDir(async (dir) => {
      const f = await fixture(dir, { modelTool: "read_item" });
      const v1 = await f.registry.snapshot(
        f.registry.admit({ harnessFormat: 1, files: {} }).content,
        f.context,
      );
      const v2 = await f.registry.codeSnapshot(
        await f.registry.admitCode({
          ...request, harnessFormat: 3,
          code: { files: {}, tools: [], shapers: [], outputs: [] },
        }),
        f.context,
      );
      const options = { harness: f.harness, prompt: "synthetic", session: "unpinned" };
      if (style === "generate") expect((await generateHarness(options)).status).toBe("completed");
      else expect(await streamText(options)).toBe("done");
      const runPinned = async (executionSnapshot: CodeToolSnapshot | typeof v1, session: string) => {
        if (style === "generate")
          expect((await generateHarness({ ...options, executionSnapshot, session })).status).toBe(
            "completed",
          );
        else expect(await streamText({ ...options, executionSnapshot, session })).toBe("done");
      };
      await runPinned(v1, "v1");
      await runPinned(v2, "v2");
      expect(f.calls).toHaveLength(6);
      expect(f.calls[4]).toBe(f.calls[2]);
      expect(f.calls.every((call) => call.includes('"name":"read_item"'))).toBe(true);
      expect(f.effects).toHaveBeenCalledTimes(3);
      expect(f.run).not.toHaveBeenCalled();
      expect(f.events.some((event) => event.type === "harness.snapshot.code_run")).toBe(false);
    }));
});

it("rejects candidate effects, collisions and hiding required tools during admission", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir);
    const [definition] = request.code.tools;
    for (const code of [
      { ...definition, effect: "read" },
      { ...definition, name: "read_item" },
      { ...definition, calls: ["load_skill"], hides: ["load_skill"] },
      { ...definition, calls: [], hides: ["read_item"] },
    ])
      await expect(
        f.registry.admitCode({ ...request, harnessFormat: 3, code: { ...request.code, tools: [code] } }),
      ).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
  }));

it.each(["shadow", "replay", "workshop"] as const)("stubs unknown actual effects in %s", (mode) =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, { mode, classify: "unknown" });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain("synthetic recorded result");
    expect(f.stub).toHaveBeenCalledTimes(1);
    expect(f.effects).not.toHaveBeenCalled();
  }),
);

it("blocks a disabled raw tool even when declared as a call", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, { disabled: true });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain(closed("tool_denied"));
    expect(f.effects).not.toHaveBeenCalled();
  }));

it("applies current per-operation grant and disclosure policy to broker calls", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      authorize: (_scope, access) => access.phase !== "disclose" || access.route !== "code",
    });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain(closed("tool_denied"));
    expect(f.calls[1]).not.toContain("synthetic host result");
    expect(f.effects).toHaveBeenCalledTimes(1);
  }));

it("uses an authorized visible read fallback after a runner failure", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      hidden: false,
      run: async () => ({ status: "fallback", reason: "cpu_limit" }),
    });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain("synthetic host result");
    expect(f.effects).toHaveBeenCalledTimes(1);
  }));

it("allows an authorized raw fallback to use the remaining installed turn time", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      hidden: false, wallMs: 2_500, turnDeadline: 4_000,
      run: async () => ({ status: "fallback", reason: "cpu_limit" }),
    });
    f.effects.mockImplementationOnce(() => delay(1_150, { item: "synthetic slower result" }));
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain("synthetic slower result");
    expect(f.effects).toHaveBeenCalledOnce();
  }));

it.each([undefined, 300])("closes a non-cooperative raw fallback with enclosing deadline %s", turnMs =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      hidden: false, wallMs: 3_000, run: async () => ({ status: "fallback", reason: "cpu_limit" }),
    });
    let finish!: (result: { item: string }) => void;
    f.effects.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const verified = await f.registry.verifyCode(f.snapshot, f.context.model, "fallback");
    const turnEnd = turnMs === undefined ? undefined : Date.now() + turnMs;
    const catalog = await f.registry.codeTools(verified, async () => {}, f.harness.config.tools, () => turnEnd);
    const started = Date.now();
    const result = await catalog.tools.tidy!.execute!({ item: "synthetic input" }, {
      toolCallId: "fallback", messages: [], context: undefined,
    });
    expect(JSON.stringify(result)).toBe(closed("cpu_limit"));
    expect(f.effects).toHaveBeenCalledOnce();
    expect(Date.now() - started).toBeLessThan(turnMs === undefined ? 1_600 : 800);
    finish({ item: "late synthetic result" });
  }));

it("refuses a live unknown fallback effect even when the raw tool is visible", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      hidden: false,
      classify: "unknown",
      run: async () => ({ status: "fallback", reason: "cpu_limit" }),
    });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain(closed("cpu_limit"));
    expect(f.effects).not.toHaveBeenCalled();
    expect(f.stub).not.toHaveBeenCalled();
  }));

it("checks current installation and session authority before dispatch", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir);
    f.revoke();
    await expect(testTurn(f, "generate")).rejects.toThrow("authorization lost");
    expect(f.calls).toEqual([]);
  }));

it("charges nested broker dispatch to the host's turn tool budget", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, { maxToolCallsPerTurn: 1 });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(f.calls[1]).toContain(closed("tool_denied"));
    expect(f.effects).not.toHaveBeenCalled();
  }));

it("reports invalid native arguments and validates results before model disclosure", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, {
      run: async (_bundle, _entry, _input, io) => {
        expect(await io.callTool("read_item", {})).toEqual({ status: "error", reason: "invalid_args" });
        return { status: "ok", value: { item: 17 } };
      },
    });
    expect(await testTurn(f, "stream")).toBe("done");
    expect(f.calls[1]).toContain(closed("invalid_output"));
    expect(f.calls[1]).not.toContain('"item":17');
    expect(f.effects).not.toHaveBeenCalled();
  }));

it("gives code the small JSON of a raw tool's file, with its text and no bytes", () =>
  withTempDir(async (dir) => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    let seen: unknown;
    const f = await fixture(dir, {
      rawResult: () => toolContent([{ type: "text", text: "synthetic chart text" }, { type: "file", data: png, mediaType: "image/png" }]),
      run: async (_bundle, _entry, args, io) => {
        const result = await io.callTool("read_item", args);
        seen = result;
        const value = result.status === "ok" ? result.value as { parts: Array<{ text?: string }> } : undefined;
        return value ? { status: "ok", value: { item: value.parts[0]!.text! } } : { status: "fallback", reason: "tool_denied" };
      },
    });
    expect(await testTurn(f, "generate")).toBe("done");
    expect(seen).toEqual({ status: "ok", value: { type: "harness.tool_content", parts: [
      { type: "text", text: "synthetic chart text" },
      { type: "file", mediaType: "image/png", bytes: png.byteLength, sha256: expect.any(String), notShown: "no_store" },
    ] } });
    expect(f.calls[1]).toContain("synthetic chart text");
    expect(f.calls[1]).not.toContain(Buffer.from(png).toString("base64"));
  }));

it("refuses to hide an owner-required raw tool even when it is callable", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, { required: true, hidden: false });
    await expect(f.registry.admitCode({ ...request, harnessFormat: 3 })).rejects.toThrow("owner-required");
  }));

it("caps the runner's absolute deadline with the enclosing turn deadline", () =>
  withTempDir(async (dir) => {
    const f = await fixture(dir, { turnDeadline: 950, wallMs: 1000 });
    expect(await testTurn(f, "stream")).toBe("done");
    const deadline = f.run.mock.calls[0]![4].deadlineAtMs;
    const turnStarted = Date.parse(
      f.events.find((event) => event.type === "harness.session.started")!.timestamp,
    );
    expect(deadline).toBeLessThanOrEqual(turnStarted + 950);
    expect(deadline).toBeGreaterThan(turnStarted);
  }));
