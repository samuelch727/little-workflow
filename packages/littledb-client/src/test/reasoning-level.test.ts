import {
  createHarness,
  CustomReasoningUnsupportedError,
  generateHarness,
  HarnessInputError,
  streamHarness,
  virtualHost,
  withCustomReasoning,
  type HarnessAgentOptions,
  type HarnessEvent,
  type HarnessReasoning,
} from "@little-stack/harness";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResolveResponseSchema, ResolvedModelSchema, type SpanInput } from "../contract.js";
import { createHarnessTracer } from "../harness/tracer.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 1, reasoning: 1 },
};
const finishReason = { unified: "stop", raw: undefined } as const;
const thinking = "Synthetic thinking text.";
const answer = "Synthetic answer.";
const custom = { custom: "fixture-X7" } as const;
const marker = "x-little-reasoning-applied";
type Mode = "generate" | "stream";
type Warnings = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>["warnings"];

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Expected injected fixture fetch."); }));
  vi.stubGlobal("AI_SDK_LOG_WARNINGS", false);
});
afterEach(() => {
  const unexpectedFetch = globalThis.fetch;
  vi.unstubAllGlobals();
  expect(unexpectedFetch).not.toHaveBeenCalled();
});

function mockModel({
  fetch,
  path = "/v1/responses",
  warnings = [],
}: { fetch?: typeof globalThis.fetch; path?: string; warnings?: Warnings } = {}) {
  async function request() {
    if (fetch === undefined) return {};
    const response = await fetch(new URL(path, "https://model.fixture.invalid"), {
      method: "POST",
      body: JSON.stringify({ model: "fixture-model" }),
    });
    return { response: { headers: Object.fromEntries(response.headers) } };
  }
  return new MockLanguageModelV3({
    provider: "fixture",
    modelId: "fixture-model",
    doGenerate: async () => ({
      ...await request(),
      content: [{ type: "reasoning", text: thinking }, { type: "text", text: answer }],
      finishReason,
      usage,
      warnings,
    }),
    doStream: async () => ({
      ...await request(),
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings },
          { type: "reasoning-start", id: "thinking" },
          { type: "reasoning-delta", id: "thinking", delta: thinking },
          { type: "reasoning-end", id: "thinking" },
          { type: "text-start", id: "answer" },
          { type: "text-delta", id: "answer", delta: answer },
          { type: "text-end", id: "answer" },
          { type: "finish", finishReason, usage },
        ],
      }),
    }),
  });
}

function fixture(model: MockLanguageModelV3, options: {
  agent?: HarnessReasoning;
  hook?: HarnessReasoning;
  capture?: boolean;
} = {}) {
  const spans: SpanInput[] = [];
  const events: HarnessEvent[] = [];
  const onError = vi.fn();
  const tracer = createHarnessTracer({ harness: "reasoning-fixture", captureContent: true, environment: "development" }, {
    onError,
    exporter: {
      enqueue: (batch) => { spans.push(...(batch.spans ?? [])); },
      flush: async () => true,
      shutdown: async () => {},
      stats: () => ({ queued: 0, sent: 0, dropped: 0 }),
    },
  });
  const harness = createHarness({
    host: virtualHost(),
    model,
    runtime: { bash: false },
    trace: { content: { captureReasoning: options.capture === true, captureModelMessages: options.capture === true } },
    ...(options.agent === undefined ? {} : { reasoning: options.agent }),
    ...(options.hook === undefined ? {} : { turnOptions: () => ({ reasoning: options.hook! }) }),
    onEvent: async (event) => {
      events.push(event);
      await tracer.onEvent(event);
    },
  });
  return {
    async run(mode: Mode, turn: Pick<HarnessAgentOptions, "reasoning" | "prepareStep"> = {}) {
      const request = { harness, prompt: "Synthetic prompt.", maxRetries: 0, headers: { "x-fixture": "keep" }, ...turn };
      if (mode === "generate") {
        const result = await generateHarness(request);
        expect(result).toMatchObject({ status: "completed", text: answer });
      } else {
        const result = streamHarness(request);
        const text = Promise.resolve(result.text);
        void text.catch(() => undefined);
        const finished = await result.finished;
        expect(finished.status).toBe("completed");
        expect(await text).toBe(answer);
      }
      expect(onError).not.toHaveBeenCalled();
    },
    events,
    step(status: "ok" | "error" = "ok") {
      const spansForStatus = spans.filter((span) => span.type === "llm" && span.status === status);
      expect(spansForStatus).toHaveLength(1);
      return spansForStatus[0]!;
    },
  };
}

describe.each(["generate", "stream"] as const)("Harness %s reasoning", (mode) => {
  const cases: {
    description: string;
    agent?: HarnessReasoning;
    hook?: HarnessReasoning;
    prepare?: HarnessReasoning | "provider-default";
    turn?: HarnessReasoning;
    level?: string;
    sent?: string;
  }[] = [
    { description: "inherits the agent setting", agent: "high", level: "high", sent: "high" },
    { description: "gives turnOptions precedence over the agent", agent: "high", hook: "medium", level: "medium", sent: "medium" },
    { description: "gives prepareStep precedence over turnOptions", agent: "high", hook: "medium", prepare: "low", level: "low", sent: "low" },
    { description: "gives an explicit turn precedence over both hooks", agent: "high", hook: "medium", prepare: "low", turn: "xhigh", level: "xhigh", sent: "xhigh" },
    { description: "keeps explicit turn default through precedence", agent: "high", hook: "medium", prepare: "low", turn: "default", level: "default" },
    { description: "keeps explicit prepareStep default through precedence", agent: "high", hook: "medium", prepare: "default", level: "default" },
    { description: "keeps explicit turnOptions default through precedence", agent: "high", hook: "default", level: "default" },
    { description: "preserves the legacy SDK prepareStep value", prepare: "provider-default", level: "default", sent: "provider-default" },
    { description: "preserves off", turn: "none", level: "none", sent: "none" },
    { description: "forwards max to the mock with the pinned SDK", turn: "max", level: "max", sent: "max" },
    { description: "preserves omission" },
    { description: "keeps a custom name out of AI SDK options", turn: custom, level: "custom" },
  ];
  it.each(cases)("$description", async ({ agent, hook, prepare, turn, level, sent }) => {
    const model = mockModel();
    const run = fixture(model, { ...(agent === undefined ? {} : { agent }), ...(hook === undefined ? {} : { hook }) });
    await run.run(mode, {
      reasoning: turn,
      ...(prepare === undefined ? {} : { prepareStep: () => ({ reasoning: prepare }) }),
    });

    const calls = mode === "generate" ? model.doGenerateCalls : model.doStreamCalls;
    expect(calls).toHaveLength(1);
    expect((calls[0] as { reasoning?: unknown }).reasoning).toBe(sent);
    const headers = new Headers(calls[0]?.headers as HeadersInit | undefined);
    headers.delete("user-agent");
    expect(Object.fromEntries(headers)).toEqual({ "x-fixture": "keep" });
    const step = run.step();
    expect(step.attributes?.reasoning).toBe(level);
    expect(step.attributes).not.toHaveProperty("reasoningApplied");
    expect(step.output).not.toHaveProperty("reasoning");
  });

  it.each(["wrapped", "spoofed", "mismatched", "absent"] as const)(
    "reports only local proof when the response is %s", async (kind) => {
      const upstream = vi.fn<typeof fetch>(async () => new Response(null, { headers: { [marker]: "1" } }));
      const transport = kind === "wrapped" ? withCustomReasoning(custom.custom, upstream)
        : kind === "mismatched" ? withCustomReasoning("different", upstream) : upstream;
      const run = fixture(mockModel(kind === "absent" ? {} : { fetch: transport }));
      await run.run(mode, { reasoning: custom });
      const step = run.step();
      expect(step.attributes?.reasoning).toBe("custom");
      if (kind === "absent") expect(step.attributes).not.toHaveProperty("reasoningApplied");
      else expect(step.attributes?.reasoningApplied).toBe(kind === "wrapped");
      expect(JSON.stringify(step)).not.toContain(custom.custom);
      const body = upstream.mock.calls[0]?.[1]?.body;
      if (kind === "absent") expect(upstream).not.toHaveBeenCalled();
      else expect(JSON.parse(String(body))).toEqual({
        model: "fixture-model",
        ...(kind === "wrapped" ? { reasoning: { effort: custom.custom } } : {}),
      });
    },
  );

  it("clears inherited reasoning even when the model has a bound custom fetch", async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null, { headers: { [marker]: "1" } }));
    const run = fixture(mockModel({ fetch: withCustomReasoning(custom.custom, upstream) }), { agent: custom });
    await run.run(mode, { reasoning: "default" });
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toEqual({ model: "fixture-model" });
    expect(run.step().attributes).toMatchObject({ reasoning: "default" });
    expect(run.step().attributes).not.toHaveProperty("reasoningApplied");
  });

  it("isolates overlapping invocations of the same requested level", async () => {
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let signalFinish!: () => void;
    const finish = new Promise<void>((resolve) => { signalFinish = resolve; });
    const upstream = vi.fn<typeof fetch>(async () => {
      signalEntered();
      await finish;
      return new Response(null);
    });
    const first = fixture(mockModel({ fetch: withCustomReasoning(custom.custom, upstream) }));
    const second = fixture(mockModel({
      fetch: async () => new Response(null, { headers: { [marker]: "1" } }),
    }));
    const running = first.run(mode, { reasoning: custom });
    await entered;
    try {
      await second.run(mode, { reasoning: custom });
    } finally {
      signalFinish();
      await running;
    }
    expect(first.step().attributes?.reasoningApplied).toBe(true);
    expect(second.step().attributes?.reasoningApplied).toBe(false);
  });

  it("carries a bounded code on errors from the local wrapper", async () => {
    const upstream = vi.fn<typeof fetch>();
    const run = fixture(mockModel({ fetch: withCustomReasoning(custom.custom, upstream), path: "/v1/unsupported" }));
    await expect(run.run(mode, { reasoning: custom })).rejects.toThrow();
    expect(upstream).not.toHaveBeenCalled();
    const step = run.step("error");
    expect(step.attributes).toMatchObject({ reasoning: "custom", reasoningCode: "unsupported" });
    expect(JSON.stringify(step)).not.toContain(custom.custom);
  });

  it("does not infer a local refusal code from the model's exception", async () => {
    const fetch: typeof globalThis.fetch = async () => { throw new CustomReasoningUnsupportedError(); };
    const run = fixture(mockModel({ fetch }));
    await expect(run.run(mode, { reasoning: custom })).rejects.toThrow();
    expect(run.step("error").attributes).toMatchObject({ reasoning: "custom" });
    expect(run.step("error").attributes).not.toHaveProperty("reasoningCode");
  });

  it("rejects an invalid custom setting before model I/O", async () => {
    const model = mockModel();
    const run = fixture(model);
    await expect(run.run(mode, { prepareStep: () => ({ reasoning: { custom: "bad name" } }) })).rejects.toThrow(HarnessInputError);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(model.doStreamCalls).toHaveLength(0);
  });
});

describe("reasoning metadata and resolver decoding", () => {
  it.each(["generate", "stream"] as const)("keeps requested level separate from captured thinking in %s", async (mode) => {
    const run = fixture(mockModel(), { capture: true });
    await run.run(mode, { reasoning: "high" });
    const response = run.events.find((event) => event.type === "harness.model.responded");
    expect(response?.metadata).toMatchObject({ reasoningLevel: "high", reasoning: { captured: true, preview: thinking } });
    expect(run.step().attributes?.reasoning).toBe("high");
    expect(run.step().output).toEqual({ text: answer, reasoning: thinking });
  });

  it.each([
    ["compatibility", "reasoning", "mapped"],
    ["ignored", "output_config.effort", "dropped"],
    ["unsupported", "fixture.reasoningEffort", "unsupported"],
    ["unrecognized", "reasoning", "mapped"],
  ])("bounds the %s warning for %s as %s", async (type, feature, code) => {
    const details = "Synthetic warning details.";
    const warnings = [{ type: "unsupported", feature: "temperature" }, { type, feature, details }] as Warnings;
    const run = fixture(mockModel({ warnings }));
    await run.run("generate", { reasoning: "default" });
    expect(run.step().attributes).toMatchObject({ reasoning: "default", reasoningCode: code });
    expect(JSON.stringify(run.step())).not.toContain(details);
  });

  it("parses older and extended synthetic model records through the real resolver schema", () => {
    const answer = { subjectId: "fixture", versionId: null, number: null, status: null, mode: "none", content: null, channel: "fixture" };
    const legacy = { id: "fixture/model", paidBy: "key", source: "agent" };
    expect(ResolveResponseSchema.parse({ ...answer, model: legacy }).model).toEqual(legacy);
    for (const [reasoning, reasoningSource] of [["default", "none"], ["xhigh", "version"], [custom, "agent"]]) {
      const model = { ...legacy, reasoning, reasoningSource };
      expect(ResolveResponseSchema.parse({ ...answer, model }).model).toEqual(model);
    }
    expect(ResolvedModelSchema.safeParse({ ...legacy, reasoning: { custom: "bad name" } }).success).toBe(false);
    expect(ResolvedModelSchema.safeParse({ ...legacy, reasoningSource: "project" }).success).toBe(false);
  });
});
