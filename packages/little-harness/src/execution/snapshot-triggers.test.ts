import { readFile } from "node:fs/promises";
import { tool, type ModelMessage, type ToolSet } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { digest } from "../harness-contract-v1/harness.js";
import { answerInputRequest } from "../human-input/answers.js";
import type { HumanInputAsk } from "../human-input/types.js";
import {
  createHarness, createHarnessCodeHooks, createHarnessSnapshotRegistry, generateHarness, safeToolGate, streamHarness, toolEffect,
  type HarnessEvent, type HarnessExecutionSnapshot,
} from "../index.js";
import { localHost } from "../local-host/index.js";
import { createInProcessCodeRunnerForTests } from "../sandbox.js";
import { legacyCodeToolSnapshot } from "../test/legacy-code-tool-snapshot.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessTriggerStore } from "../triggers/contract.js";
import type { PreparedTurn } from "../types.js";
import { resumeParked } from "./resume-parked.js";
import { assertSnapshotCatalog, snapshotState } from "./snapshot-turn.js";
import { withTurnOptions } from "./turn-options.js";
import { prepareTurnTriggers } from "./turn-tools.js";

const hash = digest("trigger fixture");
const toolchain = { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const inputs = {
  set_trigger: { id: "sample", when: { kind: "event", event: "sample.changed" }, then: { prompt: "Check sample." } },
  remove_trigger: { id: "sample" },
  test_trigger: { script: "agent:sample.ts" },
  list_triggers: {},
};
const names = Object.keys(inputs);
type Options = {
  enabled?: boolean;
  store?: boolean;
  shadow?: boolean;
  hooks?: boolean;
  prepared?: Pick<PreparedTurn, "triggerMode" | "triggerTestSource">;
  calls?: Record<string, unknown>;
  files?: Record<string, string>;
  denySkillDisclosure?: boolean;
  denySkillExposure?: boolean;
  onlyLoader?: boolean;
  prepareStep?: { activeTools: string[]; toolChoice?: { type: "tool"; toolName: string } };
  park?: boolean;
};

async function fixture(dir: string, format: 1 | 2 | 3, options: Options = {}) {
  const events: HarnessEvent[] = [];
  let authorized = true;
  const store = {
    set: vi.fn<HarnessTriggerStore["set"]>(async () => ({ status: "pending", id: "sample", reason: "owner_approval" })),
    remove: vi.fn<HarnessTriggerStore["remove"]>(async () => ({ removed: false })),
    test: vi.fn<HarnessTriggerStore["test"]>(async () => ({
      record: { at: "2026-01-01T00:00:00Z", ms: 1, status: "ok", calls: [], logs: [], fired: false },
      state: null, case: null,
    })),
    list: vi.fn<HarnessTriggerStore["list"]>(async () => []),
  };
  let sandboxTools: ToolSet = {};
  const calls = Object.entries(options.calls ?? { list_triggers: {} }).map(([toolName, input]) => ({
    type: "tool-call" as const, toolCallId: toolName + "_1", toolName, input: JSON.stringify(input),
  }));
  const stop = { unified: "stop" as const, raw: "stop" };
  const invoke = { unified: "tool-calls" as const, raw: "tool-calls" };
  const model = new MockLanguageModelV3({
    doGenerate: [
      ...(calls.length ? [{ content: calls, finishReason: invoke, usage, warnings: [] }] : []),
      { content: [{ type: "text", text: "done" }], finishReason: stop, usage, warnings: [] },
    ],
    doStream: async ({ prompt }) => {
      const first = calls.length && !prompt.some(message => message.role === "tool");
      return { stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] },
        ...(first ? calls : [
          { type: "text-start" as const, id: "t" },
          { type: "text-delta" as const, id: "t", delta: "done" },
          { type: "text-end" as const, id: "t" },
        ]),
        { type: "finish", finishReason: first ? invoke : stop, usage },
      ]) };
    },
  });
  const humanInput = { tool: false as const, deliver: async () => {} };
  const read = tool({
    inputSchema: z.strictObject({}),
    execute: async (_input, context) => {
      if (!options.park) return "sample";
      const ask = (context as typeof context & { ask: HumanInputAsk }).ask;
      const result = await ask({ question: "Which label?" }, { key: "label", wait: true });
      return result.status === "parked" ? result.output : result.answer?.text;
    },
  });
  const tools = options.onlyLoader ? {} : { read };
  const readNames = Object.keys(tools);
  const readEffect = options.park ? "write" : "read";
  const nested: unknown[] = [];
  const policy = { capabilityPolicyHash: hash, fallbackPolicyHash: hash, flowPolicyHash: hash, limitsPolicyHash: hash };
  const limits = { cpuMs: 100, memoryBytes: 1_048_576, outputBytes: 4096 };
  const registry = await createHarnessSnapshotRegistry({
    runtime: hash, turnLimits: { maxSteps: 3 },
    tools: options.onlyLoader ? {} : { read: { tool: read, effect: readEffect, implementationHash: hash } },
    envelope: {
      allowedTools: readNames,
      defaultTools: readNames,
      ...(options.prepareStep === undefined ? {} : {
        requiredTools: readNames,
        allowedHooks: { prepareStep: ["catalog"] },
        defaultHooks: { prepareStep: { profile: "catalog" } },
      }),
    },
    ...(options.prepareStep === undefined ? {} : {
      hooks: { prepareStep: { catalog: {
        implementationHash: hash, parameters: {}, defaults: {}, order: 0, staticHints: "",
        handler: () => options.prepareStep,
      } } },
    }),
    capabilities: {
      installation: hash, authorize: () => authorized && "sample_session",
      ...(options.park ? { humanInput: { policy: hash, options: humanInput, tools: ["read"] } } : {}),
    },
    code: {
      toolchain, format3: { toolchain },
      policy, limits,
      runner: createInProcessCodeRunnerForTests(() => async (_, io) => {
        for (const [name, input] of Object.entries(inputs)) nested.push(await io.callTool(name, input));
        return "checked";
      }),
      loadArtifacts: files => files, compileSchema: () => () => true,
      callableTools: options.park ? [] : readNames, assertCurrent() {},
      authorize: (_scope, access) => access.tool !== "load_skill" ||
        !(access.phase === "disclose" && options.denySkillDisclosure || access.phase === "expose" && options.denySkillExposure),
      classify: () => readEffect, mode: () => options.shadow ? "shadow" : "live",
    },
  });
  const context = { model, ...registry.capabilityPins! };
  const code = {
    files: { "review.ts": "export function review() { return 'checked'; }" },
    tools: [{ name: "review", file: "review.ts", export: "review", description: "Check the sample.", inputSchema: {}, calls: options.park ? [] : ["read"] }],
    shapers: [], outputs: [],
  } as const;
  const codeHooks = options.hooks ? createHarnessCodeHooks(registry, {
    toolchain, format3Toolchain: toolchain, policy, limits, declaredOutputs: {},
    managedAuthority: { timeoutMs: 1000, async prepareRun() { throw new Error("Unexpected hook invocation"); } },
    assertCurrent() {}, loadModules: () => ({}),
    reply: { projectDraft: draft => draft.text, authorizeChat: text => text, authorizeOutput: () => false },
  }) : undefined;
  const files = options.files ?? {};
  const base = registry.admit({ harnessFormat: 1, files }).content;
  const executionSnapshot = codeHooks
    ? await codeHooks.snapshot({ ...base, harnessFormat: 3, code: { files: {}, tools: [], shapers: [], outputs: [] } }, context, {})
    : format === 1 ? await registry.snapshot(base, context)
    : format === 2 ? await legacyCodeToolSnapshot(registry, context, { code, files })
    : await registry.codeSnapshot(await registry.admitCode({ harnessFormat: 3, files, code }), context);
  const harnessFor = (selectedModel = model) => {
    const host = localHost({ dataDir: dir });
    return createHarness({
      ...(codeHooks ? { codeHooks } : {}),
      model: selectedModel, executionRegistry: registry, runtime: { bash: false }, tools, triggers: options.enabled ?? true,
      ...(options.park ? { humanInput } : {}),
      host: {
        ...host,
        async prepareTurn(args) {
          const prepared = await host.prepareTurn(args);
          return {
            ...prepared, ...options.prepared, ...(options.store === false ? {} : { triggerStore: store }),
            createSandbox(request) {
              sandboxTools = request.tools!;
              return prepared.createSandbox(request);
            },
          };
        },
      },
      onEvent(event) { events.push(event); },
    });
  };
  const harness = harnessFor();
  const turn = { harness, executionSnapshot, session: "sample", prompt: "Check the fixture." };
  return { turn, events, model, store, nested, harnessFor, registry, sandboxTools: () => sandboxTools, revoke: () => { authorized = false; } };
}

describe.each(["generate", "stream"] as const)("%s snapshot triggers", api => {
  async function run(f: Awaited<ReturnType<typeof fixture>>) {
    const result = await (api === "generate" ? generateHarness(f.turn) : streamHarness(f.turn).finished);
    expect(result.status).toBe("completed");
    return api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
  }

  it.each([1, 2, 3] as const)("offers and discloses the host catalog in format %i", format =>
    withTempDir(async dir => {
      const f = await fixture(dir, format);
      const seen = await run(f);
      const expected = ["read", ...(format === 1 ? [] : ["review"]), ...names].sort();
      expect(seen).toHaveLength(2);
      for (const request of seen) expect(request.tools?.map(t => t.name).sort()).toEqual(expected);
      const catalog = f.events.find(e => e.type === "harness.snapshot.catalog_presented");
      expect(catalog?.metadata?.tools).toEqual(expect.arrayContaining(expected));
      expect(catalog?.metadata?.tools).toHaveLength(expected.length);
      expect(f.store.list).toHaveBeenCalledOnce();
      const tools = f.sandboxTools();
      expect(names.map(name => toolEffect(tools, name))).toEqual(["write", "write", "read", "read"]);
      expect(Object.keys(f.turn.harness.config.tools)).toEqual(["read"]);
    }));

  it.each([{ store: false }, { enabled: false }])("keeps the original catalog with %o", options =>
    withTempDir(async dir => {
      const f = await fixture(dir, 1, { ...options, calls: {} });
      const seen = await run(f);
      expect(seen[0]?.tools?.map(t => t.name)).toEqual(["read"]);
      expect(f.events.find(e => e.type === "harness.snapshot.catalog_presented")?.metadata?.tools).toEqual(["read"]);
    }));

  it.each([
    { format: 1, prepared: { triggerMode: "test" } },
    { format: 2, prepared: { triggerTestSource: { kind: "saved", name: "sample" } } },
    { format: 3, shadow: true },
    { format: 3, shadow: true, hooks: true },
  ] as const)("refuses both writes during a test or shadow with %o", options =>
    withTempDir(async dir => {
      const f = await fixture(dir, options.format, { ...options, calls: inputs });
      const seen = await run(f);
      expect(f.store.set).not.toHaveBeenCalled();
      expect(f.store.remove).not.toHaveBeenCalled();
      expect(f.store.list).toHaveBeenCalledOnce();
      const effects = Object.fromEntries(f.events.filter(e => e.type === "harness.tool_call.succeeded")
        .map(e => [e.metadata?.toolName, e.metadata?.effect]));
      expect(effects).toEqual({ set_trigger: "write", remove_trigger: "write", test_trigger: "read", list_triggers: "read" });
      const results = seen[1]?.prompt.flatMap(message => message.role === "tool" ? message.content : []);
      for (const toolName of ["set_trigger", "remove_trigger"]) {
        expect(results).toContainEqual(expect.objectContaining({
          toolName, output: expect.objectContaining({ value: expect.objectContaining({ reason: "test_run" }) }),
        }));
      }
      if (options.format === 2) expect(f.store.test).toHaveBeenCalledWith(inputs.test_trigger, options.prepared.triggerTestSource);
      else expect(f.store.test).not.toHaveBeenCalled();
    }));
});

describe.each(["generate", "stream"] as const)("%s snapshot skill lookup", api => {
  const files = {
    "skills/one/SKILL.md": "---\nname: one\ndescription: First synthetic skill\n---\n[Guide](../../references/guide.md)",
    "skills/two/SKILL.md": "---\nname: two\ndescription: Second synthetic skill\n---\nSecond synthetic skill.",
    "references/guide.md": "Synthetic guide.",
  };

  it("opens the stored format 1 snapshot with the same content and pins", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, 1, { enabled: false, calls: {} });
      // This installation was saved before the loader's error response changed.
      const stored = JSON.parse(await readFile(new URL("./fixtures/empty-format1-skill-catalog.json", import.meta.url), "utf8")) as HarnessExecutionSnapshot;
      expect(f.turn.executionSnapshot).toEqual(stored);
      expect(stored.content.tools.load_skill?.enabled).toBe(true);
      expect(f.registry.descriptor).toMatchObject({ tools: { load_skill: {
        implementationHash: stored.content.tools.load_skill?.implementationHash,
      } } });
      expect(f.registry.requiredTools).toContain("load_skill");

      const turn = { ...f.turn, executionSnapshot: stored, activeTools: ["load_skill", "read"] };
      if (api === "generate") {
        await expect(generateHarness(turn)).resolves.toMatchObject({ status: "completed", text: "done" });
      } else {
        const streamed = streamHarness(turn);
        await expect(streamed.finished).resolves.toMatchObject({ status: "completed" });
        await expect(streamed.text).resolves.toBe("done");
      }
      const calls = api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tools?.map(tool => tool.name)).toEqual(["read"]);
      expect(turn.activeTools).toEqual(["load_skill", "read"]);
      expect(f.events.find(event => event.type === "harness.snapshot.catalog_presented")?.metadata).toMatchObject({
        executionHash: stored.executionHash,
        registryHash: stored.registryHash,
        envelopeHash: stored.envelopeHash,
        pins: stored.pins,
        contentHash: digest(stored.content),
        tools: ["read"],
        files: [],
      });
    }));

  it.each([1, 2, 3] as const)("normalizes caller and hook lists with no skills in format %i", format =>
    withTempDir(async dir => {
      const prepareStep = { activeTools: ["load_skill", "read"] };
      const f = await fixture(dir, format, { enabled: false, calls: {}, prepareStep });
      const enabled = format === 1 ? ["read"] : ["read", "review"];
      const run = (activeTools: string[]) => api === "generate" ? generateHarness({ ...f.turn, activeTools })
        : streamHarness({ ...f.turn, activeTools }).finished;
      for (const invalid of [[], ["load_skill"], [...enabled, "unlisted"], [...enabled.slice(1), "unlisted"], [...enabled, "read"]]) {
        await expect(run(invalid)).rejects.toThrow(/active tools|select optional tools/i);
      }
      await expect(run(["load_skill", ...enabled])).resolves.toMatchObject({ status: "completed" });
      const calls = api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tools?.map(tool => tool.name)).toEqual(["read"]);
      expect(f.events.find(e => e.type === "harness.snapshot.catalog_presented")?.metadata?.tools).toEqual(enabled);
      expect(prepareStep.activeTools).toEqual(["load_skill", "read"]);
    }));

  it.each([
    { activeTools: ["load_skill"] },
    { activeTools: ["read", "unlisted"] },
    { activeTools: ["read", "load_skill"], toolChoice: { type: "tool", toolName: "load_skill" } },
  ] as const)("refuses a hook that removes a required tool or exceeds its scope (%o)", prepareStep =>
    withTempDir(async dir => {
      const f = await fixture(dir, 1, { enabled: false, calls: {}, prepareStep: { ...prepareStep, activeTools: [...prepareStep.activeTools] } });
      await expect(api === "generate" ? generateHarness(f.turn) : streamHarness(f.turn).finished)
        .rejects.toThrow(/hook removed required tools|hook tool choice/i);
      expect(f.model.doGenerateCalls.concat(f.model.doStreamCalls)).toHaveLength(0);
    }));

  it("answers when the loader was the only installed tool", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, 1, { enabled: false, calls: {}, onlyLoader: true });
      const turn = { ...f.turn, activeTools: ["load_skill"] };
      await expect(api === "generate" ? generateHarness(turn) : streamHarness(turn).finished)
        .resolves.toMatchObject({ status: "completed" });
      const calls = api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tools ?? []).toEqual([]);
      expect(f.events.find(e => e.type === "harness.snapshot.catalog_presented")?.metadata?.tools).toEqual([]);
    }));

  it.each([1, 2, 3] as const)("opens the only skill with its pinned text in format %i", format =>
    withTempDir(async dir => {
      const skill = files["skills/one/SKILL.md"];
      const f = await fixture(dir, format, {
        enabled: false, calls: { load_skill: { name: "one" } },
        files: { "skills/one/SKILL.md": skill, "references/guide.md": files["references/guide.md"] },
      });
      await expect(api === "generate" ? generateHarness(f.turn) : streamHarness(f.turn).finished)
        .resolves.toMatchObject({ status: "completed" });
      const calls = api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
      expect(calls[0]?.tools?.map(tool => tool.name)).toContain("load_skill");
      expect(calls[0]?.prompt).toContainEqual(expect.objectContaining({ role: "system", content: expect.stringContaining('"name":"one"') }));
      expect(calls[1]?.prompt.flatMap(message => message.role === "tool" ? message.content : [])).toContainEqual(expect.objectContaining({
        toolName: "load_skill", output: { type: "json", value: { name: "one", file: "skills/one/SKILL.md", content: skill, otherFiles: ["references/guide.md"] } },
      }));
    }));

  it("still refuses an authorized catalog that lacks the required loader for a version with skills", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, 2, { enabled: false, calls: {}, files, denySkillExposure: true });
      await expect(api === "generate" ? generateHarness(f.turn) : streamHarness(f.turn).finished)
        .rejects.toThrow(/include all owner-required tools/i);
      expect(f.model.doGenerateCalls.concat(f.model.doStreamCalls)).toHaveLength(0);
    }));

  it.each([1, 2, 3] as const)("cold-resumes a parked format %i turn without offering the loader", format =>
    withTempDir(async dir => {
      const f = await fixture(dir, format, { enabled: false, calls: { read: {} }, park: true });
      const turn = { ...f.turn, activeTools: format === 1 ? ["read", "load_skill"] : ["read", "review", "load_skill"] };
      const oldError = "SnapshotSkillLookupError: This agent has no skills, so load_skill can't open anything. Answer without it.";
      if (format === 1) {
        // Seed the result an older Format 1 run would have saved before it parked.
        const history: ModelMessage[] = [
          { role: "assistant", content: [{ type: "tool-call", toolCallId: "old_load", toolName: "load_skill", input: { name: "guess" } }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: "old_load", toolName: "load_skill", output: { type: "error-text", value: oldError } }] },
        ];
        const results = turn.harness.config.host.durable!.results;
        const commit = results.commit.bind(results);
        vi.spyOn(results, "commit").mockImplementation((key, value, patch) => {
          const parked = value as { continuationId?: string; messages?: ModelMessage[] } | undefined;
          if (!parked?.continuationId || !parked.messages) return commit(key, value, patch);
          const [user, ...tail] = parked.messages;
          return commit(key, { ...parked, messages: [user, ...history, ...tail] }, patch);
        });
      }
      const parked = await (api === "generate" ? generateHarness(turn) : streamHarness(turn).finished);
      if (parked.status !== "parked") throw new Error("Expected the fixture to park.");
      const model = new MockLanguageModelV3({ doGenerate: [{
        content: [{ type: "text", text: "Continued" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
      }] });
      const harness = f.harnessFor(model);
      await answerInputRequest({ harness, sessionId: parked.session.id, key: "label", answer: { text: "Blue" } });
      const result = await resumeParked({ harness });
      expect(result.failed).toEqual([]);
      expect(result.resumed[0]?.result).toMatchObject({ status: "completed", text: "Continued" });
      expect(model.doGenerateCalls).toHaveLength(1);
      const request = model.doGenerateCalls[0]!;
      expect(request.tools?.map(tool => tool.name)).toEqual(format === 1 ? ["read"] : ["read", "review"]);
      expect(JSON.stringify(request.prompt)).toContain("Blue");
      if (format === 1) expect(request.prompt.flatMap(message => message.role === "tool" ? message.content : [])).toContainEqual({
        type: "tool-result", toolCallId: "old_load", toolName: "load_skill", output: { type: "error-text", value: oldError },
      });
      expect(f.events.filter(e => e.type === "harness.snapshot.tool_effect" && e.metadata?.tool === "load_skill")).toEqual([]);
      const catalogs = f.events.filter(e => e.type === "harness.snapshot.catalog_presented");
      expect(catalogs).toHaveLength(2);
      for (const event of catalogs) expect(event.metadata).toMatchObject({
        executionHash: turn.executionSnapshot.executionHash,
        tools: format === 1 ? ["read"] : ["read", "review"],
      });
    }));

  it.each([
    { format: 1, denySkillDisclosure: false },
    { format: 2, denySkillDisclosure: false },
    { format: 2, denySkillDisclosure: true },
  ] as const)("keeps the lookup failure within disclosure policy for %o", scenario =>
    withTempDir(async dir => {
      const f = await fixture(dir, scenario.format, {
        ...scenario,
        enabled: false,
        calls: { load_skill: { name: "private/guessed.md", file: "private/guessed.md" } },
        files,
      });
      const run = await (api === "generate" ? generateHarness(f.turn) : streamHarness(f.turn).finished);
      expect(run.status).toBe("completed");
      const calls = api === "generate" ? f.model.doGenerateCalls : f.model.doStreamCalls;
      expect(calls[0]?.prompt).toContainEqual(expect.objectContaining({
        role: "system", content: expect.stringContaining('"name":"one"'),
      }));
      expect(calls[0]?.prompt).toContainEqual(expect.objectContaining({
        role: "system", content: expect.stringContaining('"name":"two"'),
      }));
      const errors = calls[1]?.prompt.flatMap(message => message.role === "tool" ? message.content : []);
      const generic = "The installed code snapshot tool was unavailable or unauthorized.";
      const expected = scenario.denySkillDisclosure ? `HarnessInputError: ${generic}`
        : "SnapshotSkillLookupError: Unknown snapshot skill. Available skills are one, two.";
      expect(errors).toEqual([expect.objectContaining({
        toolName: "load_skill", output: { type: "error-text", value: expected },
      })]);
      expect(f.events.filter(event => event.type === "harness.snapshot.file_opened")).toEqual([]);
      expect(f.events.filter(event => event.type === "harness.snapshot.tool_effect" && event.metadata?.tool === "load_skill")
        .map(event => event.metadata?.outcome)).toEqual(["attempted", "uncertain"]);
      const failure = f.events.find(event => event.type === "harness.tool_call.failed");
      expect(failure?.metadata?.error).toMatchObject({
        message: scenario.denySkillDisclosure ? generic : "Unknown snapshot skill.",
      });
    }));
});

it.each([
  { snapshot: true, capture: true, context: true },
  { snapshot: true, capture: false, context: true },
  { snapshot: false, capture: true, context: true },
  { snapshot: false, capture: true, context: false },
])("keeps the trigger catalog across two streamed steps with %o", ({ snapshot, capture, context }) =>
  withTempDir(async dir => {
    const f = await fixture(dir, 1);
    const { executionSnapshot, ...ordinary } = f.turn;
    const result = await streamHarness({
      ...ordinary,
      ...(snapshot ? { executionSnapshot } : {}),
      contextPolicy: context && { compressAt: 24000, summaries: false },
      trace: {
        redaction: { values: ["fixture"] },
        content: { captureModelMessages: capture, captureToolInputs: capture, captureToolOutputs: capture },
      },
    }).finished;
    expect(result.status).toBe("completed");
    expect(f.store.list).toHaveBeenCalledOnce();
    const calls = f.model.doStreamCalls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.tools?.map(t => t.name)).toEqual(expect.arrayContaining(names));
    expect(calls[1]?.tools).toEqual(calls[0]?.tools);
    expect(calls[1]?.prompt.at(-1)).toMatchObject({
      role: "tool", content: [{ toolName: "list_triggers", output: { type: "json", value: [] } }],
    });
    const requests = f.events.filter(e => e.type === "harness.model.called");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.metadata?.request).toMatchObject({
      messages: [{ content: capture ? { captured: true, redacted: true } : { captured: false } }],
    });
    const listed = f.events.find(e => e.type === "harness.tool_call.succeeded")?.metadata;
    expect(listed?.toolName).toBe("list_triggers");
    if (capture) {
      expect(listed?.input).toMatchObject({ captured: true, preview: "{}" });
      expect(listed?.output).toMatchObject({ captured: true, preview: "[]" });
    } else {
      expect(listed).not.toHaveProperty("input");
      expect(listed).not.toHaveProperty("output");
    }
  }));

it("leaves live writes to the session store", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, 3, { calls: inputs, prepared: { triggerMode: "live" } });
    const result = await generateHarness(f.turn);
    expect(result.status).toBe("completed");
    expect(f.store.set).toHaveBeenCalledWith({ ...inputs.set_trigger, then: { kind: "turn", prompt: "Check sample." } });
    expect(f.store.remove).toHaveBeenCalledWith("sample");
    expect(f.store.test).toHaveBeenCalledWith(inputs.test_trigger, { kind: "live" });
  }));

it("checks managed authority again before disclosing the result of a trigger read", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, 3);
    f.store.list.mockImplementationOnce(async () => {
      f.revoke();
      return [];
    });
    await expect(generateHarness(f.turn)).rejects.toThrow(/authorization/);
    expect(f.store.list).toHaveBeenCalledOnce();
    expect(f.events.some(e => e.type === "harness.tool_call.succeeded")).toBe(false);
    expect(f.model.doGenerateCalls).toHaveLength(1);
  }));

it.each([2, 3] as const)("denies every host trigger to format %i reviewer code", format =>
  withTempDir(async dir => {
    const f = await fixture(dir, format, { calls: { review: {} } });
    await generateHarness(f.turn);
    expect(f.nested).toEqual(names.map(() => ({ status: "error", reason: "denied" })));
    for (const method of Object.values(f.store)) expect(method).not.toHaveBeenCalled();
  }));

it("still refuses foreign, missing and replaced tools after admitting host triggers", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, 1);
    const session = await f.turn.harness.config.host.sessions.getOrCreate({ id: f.turn.session });
    const state = snapshotState(await withTurnOptions(f.turn, session))!;
    const original = state.tools;
    const { tools } = await prepareTurnTriggers(f.turn.harness.config.triggers, { triggerStore: f.store }, undefined, state);
    const actual: ToolSet = { ...original, ...tools };
    expect(() => assertSnapshotCatalog(state, actual)).not.toThrow();
    expect(() => assertSnapshotCatalog(state, { ...actual, foreign: original.read! })).toThrow(/catalog differs/);
    for (const [name, instance] of Object.entries(actual)) {
      const missing = { ...actual };
      delete missing[name];
      expect(() => assertSnapshotCatalog(state, missing)).toThrow(/catalog differs/);
      expect(() => assertSnapshotCatalog(state, { ...actual, [name]: { ...instance } })).toThrow(/catalog differs/);
    }
  }));

it("keeps standard tool gates off the snapshot dispatcher", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, 1);
    await expect(generateHarness({ ...f.turn, toolGate: safeToolGate() })).rejects.toThrow(/separate policy/);
    expect(f.model.doGenerateCalls).toHaveLength(0);
  }));
