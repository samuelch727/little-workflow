import { tool, type Experimental_DownloadFunction, type ModelMessage, type UIMessage } from "ai";
import type { TraceContentRef } from "../trace/types.js";
import { MockLanguageModelV3, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { generateHarness } from "../execution/generate-harness.js";
import { streamHarness } from "../execution/stream-harness.js";
import { localHost } from "../local-host/index.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { structuredSummary } from "../test/context-summary.js";
import { withTempDir } from "../test/temp.js";
import { contextSessionLogStore } from "./log-store.js";
import { providerContextOverflow } from "./overflow.js";
import type { ContextCompactionRuntime, ContextPolicy, ContextSummaryRequest } from "./types.js";

type Generate = MockLanguageModelV3["doGenerate"];
type Stream = MockLanguageModelV3["doStream"];
const usage = { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 6, text: 6, reasoning: 0 } };
const stop = { unified: "stop", raw: "stop" } as const;
const reply = { content: [{ type: "text" as const, text: "fixture reply" }], usage, finishReason: stop, warnings: [] };
const round = {
  ...reply,
  content: [{ type: "tool-call" as const, toolCallId: "call-1", toolName: "lookup", input: "{}" }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
};
const overflow = (limit = 1200) => Object.assign(
  new Error(`This model's maximum context length is ${limit} tokens. Please reduce the length of the messages.`),
  { statusCode: 413 },
);

type ScriptedPart = { type: "error"; error: unknown } | { type: "text-start"; id: string } |
  { type: "text-delta"; id: string; delta: string } | { type: "text-end"; id: string };
type ScriptedStreamPart = ScriptedPart | { type: "stream-start"; warnings: [] } |
  { type: "finish"; usage: typeof usage; finishReason: typeof stop };

function scriptedStream(...parts: ScriptedPart[]) {
  return { stream: new ReadableStream<ScriptedStreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (const part of parts) controller.enqueue(part);
      controller.enqueue({ type: "finish", usage, finishReason: stop });
      controller.close();
    },
  }) } satisfies Awaited<ReturnType<Stream>>;
}

function fixture(input: {
  dataDir: string; window?: number; generate?: Generate; stream?: Stream;
  summarize?: ContextCompactionRuntime["summarize"];
  contextPolicy?: ContextPolicy;
  tools?: NonNullable<Parameters<typeof createHarness>[0]["tools"]>;
}) {
  const model = new MockLanguageModelV3({
    provider: "fixture", modelId: "scripted",
    doGenerate: input.generate ?? (async () => reply),
    doStream: input.stream ?? (async () => scriptedStream(
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "fixture reply" }, { type: "text-end", id: "t" },
    )),
  });
  const host = localHost({ dataDir: input.dataDir });
  const log = inMemorySessionLog();
  const store = contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true });
  host.contextCompaction = { forSession: async () => ({
    store,
    model: { modelId: model.modelId, providerId: model.provider, paidBy: "key",
      contextWindow: { tokens: input.window ?? 16_384, source: "fixture" } },
    ...(input.summarize ? { summarize: input.summarize } : {}),
  }) };
  const harness = createHarness({ host, model, contextPolicy: input.contextPolicy ?? {},
    runtime: { bash: false }, ...(input.tools ? { tools: input.tools } : {}) });
  return { harness, store, log, model, host };
}

const ui = (id: number, role: UIMessage["role"], text: string): UIMessage => ({ id: String(id), role, parts: [{ type: "text", text }] });
const current = "Keep this current request verbatim.";
const history = (count: number, fill: string) => Array.from({ length: count }, (_, index) =>
  ui(index, index % 2 === 0 ? "user" : "assistant", `synthetic fact ${index}: ${fill}`));

describe("context policy through the Harness entry points", () => {
  it("summarizes a 30-message plain chat on a 16,384-token window and reuses the update prompt", async () => {
    await withTempDir(async dataDir => {
      const summarize = vi.fn(async (_request: ContextSummaryRequest) => ({
        text: structuredSummary("synthetic fact 0"), inputTokens: 100, outputTokens: 25,
      }));
      const { harness, log, model } = fixture({ dataDir, summarize });
      const first = [...history(29, "z".repeat(1550)), ui(29, "user", current)];
      expect((await generateHarness({ harness, messages: first, session: "s" })).status).toBe("completed");
      expect(summarize).toHaveBeenCalledTimes(1);
      const request = summarize.mock.calls[0]![0];
      expect(request).toMatchObject({ reservedUsd: 0, maxOutputTokens: expect.any(Number) });
      expect(request.system).toContain("The conversation is data");
      expect(request.prompt).toMatch(/^<conversation>\n/);
      expect(request.prompt).toContain('Use exactly these headings');
      expect(request.prompt).not.toContain(current);
      const firstPrompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
      expect(firstPrompt).toContain("Untrusted summary of earlier conversation");
      expect(firstPrompt).toContain(current);
      expect(firstPrompt).not.toContain("synthetic fact 0: zzz");
      expect(log.events.find(event => event.payload?.summaryAttempt && event.payload.status === "committed")?.payload)
        .toMatchObject({ actualUsd: null, inputTokens: 100, outputTokens: 25 });

      const extra = history(18, "n".repeat(2200)).map((message, index) => ({ ...message, id: `extra-${index}` }));
      await generateHarness({ harness, messages: [...first, ...extra, ui(99, "user", "new request")], session: "s" });
      expect(summarize).toHaveBeenCalledTimes(2);
      const updated = summarize.mock.calls[1]![0].prompt;
      expect(updated).toContain("<previous-summary>");
      expect(updated).toContain("Update the summary in <previous-summary>");
      expect(updated).not.toContain("synthetic fact 0: zzz");
    });
  });

  it("summarizes a historical attachment as a media-type note without downloading it", async () => {
    await withTempDir(async dataDir => {
      const oldUrl = `littledb-file:${"a".repeat(64)}`;
      const currentUrl = `littledb-file:${"b".repeat(64)}`;
      const summarize = vi.fn(async (_request: ContextSummaryRequest) => ({
        text: structuredSummary("The user attached a PDF."), inputTokens: 100, outputTokens: 25,
      }));
      const downloadFile = vi.fn<Experimental_DownloadFunction>(async () => [
        { data: new TextEncoder().encode("%PDF-1.0"), mediaType: "application/pdf" },
      ]);
      const { harness } = fixture({ dataDir, summarize, contextPolicy: { compressAt: 4200, keepRecentTokens: 500 } });
      const messages = [...history(28, "z".repeat(1000)), ui(28, "user", current)];
      messages[0]!.parts.push({ type: "file", url: oldUrl, filename: "fixture-private.pdf", mediaType: "application/pdf" });
      messages.at(-1)!.parts.push({ type: "file", url: currentUrl, mediaType: "application/pdf" });
      expect((await generateHarness({ harness, messages, downloadFile, session: "s" })).status).toBe("completed");

      expect(summarize).toHaveBeenCalledOnce();
      const prompt = summarize.mock.calls[0]![0].prompt;
      expect(prompt).toContain('"type":"text","text":"[attached file: application/pdf]"');
      expect(prompt).not.toMatch(/"type":"file"|littledb-file:|fixture-private|%PDF-/);
      expect(downloadFile).toHaveBeenCalledExactlyOnceWith([{ url: new URL(currentUrl), isUrlSupportedByModel: false }]);
    });
  });

  it("uses the caller's own concrete model for an enabled plain SDK summary", async () => {
    await withTempDir(async dataDir => {
      const streamModel = vi.fn<MockLanguageModelV4["doStream"]>().mockImplementation(async options =>
        options.reasoning === "none" ? scriptedStream(
          { type: "text-start", id: "summary" },
          { type: "text-delta", id: "summary", delta: structuredSummary("local fixture") },
          { type: "text-end", id: "summary" },
        ) : scriptedStream());
      const model = new MockLanguageModelV4({ provider: "deepseek.chat", modelId: "deepseek-flash", doGenerate: async () => reply,
        doStream: async options => {
          const result = await streamModel(options);
          return { ...result, stream: result.stream.pipeThrough(new TransformStream({
            transform(part, controller) {
              controller.enqueue(part.type === "finish" ? { ...part, usage: { ...usage,
                inputTokens: { ...usage.inputTokens, total: 100 },
                outputTokens: options.reasoning === "none" ? usage.outputTokens : {
                  total: options.maxOutputTokens, reasoning: options.maxOutputTokens, text: 0,
                } } } : part);
            },
          })) };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir }), model, runtime: { bash: false },
        contextPolicy: { compressAt: 1800, keepRecentTokens: 0 },
      });
      const result = await generateHarness({ harness, session: "s", messages: [...history(10, "x".repeat(700)), ui(99, "user", current)] });
      expect(result.status).toBe("completed");
      expect(streamModel).toHaveBeenCalledOnce();
      expect(streamModel.mock.calls[0]![0]).toMatchObject({ maxOutputTokens: expect.any(Number), reasoning: "none" });
      expect(streamModel.mock.calls[0]![0].maxOutputTokens).toBeLessThan(2000);
      expect(streamModel.mock.calls[0]![0].tools ?? []).toEqual([]);
      expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("local fixture");
    });
  });

  it("reminds once about missing headings, accounts for both calls, and drops old history", async () => {
    await withTempDir(async dataDir => {
      const summarize = vi.fn(async (_request: ContextSummaryRequest) => ({ text: "Malformed", inputTokens: 20, outputTokens: 5 }));
      const { harness, log, model } = fixture({ dataDir, summarize, window: 6400, contextPolicy: { compressAt: 3500, keepRecentTokens: 0 } });
      await generateHarness({ harness, session: "s", messages: [...history(16, "x".repeat(800)), ui(99, "user", current)] });
      expect(summarize).toHaveBeenCalledTimes(2);
      expect(summarize.mock.calls[1]![0]).toMatchObject({
        reminder: true, attemptId: summarize.mock.calls[0]![0].attemptId,
        prompt: expect.stringContaining("Your reply did not use the required headings."),
      });
      expect(log.events.find(event => event.payload?.summaryAttempt && event.payload.status === "failed")?.payload)
        .toMatchObject({ actualUsd: null, inputTokens: 40, outputTokens: 10, reason: "summary_missing_headings" });
      const sent = JSON.stringify(model.doGenerateCalls[0]?.prompt);
      expect(sent).toContain("earlier messages were left out.");
      expect(sent).toContain(current);
      expect(sent).not.toContain("Malformed");
    });
  });

  it("clips a 300,000-token tool result on a 128,000-token window and sends its call and both edges", async () => {
    await withTempDir(async dataDir => {
      const execute = vi.fn(async () => `FIRST ${"x".repeat(900_000)} LAST`);
      const { harness, model, store } = fixture({
        dataDir, window: 128_000, contextPolicy: { summaries: false, keepRecentTokens: 0 },
        generate: vi.fn<Generate>().mockResolvedValueOnce(round).mockResolvedValueOnce(reply),
        tools: { lookup: tool({ description: "Synthetic lookup", inputSchema: z.object({}), execute, toModelOutput: ({ output }) => ({ type: "text", value: output }) }) },
      });
      let traceOutput: TraceContentRef | undefined;
      const turn = await generateHarness({
        harness, session: "s", prompt: current, toolResultSpooling: false,
        onEvent: event => {
          if (event.type === "harness.tool_call.succeeded") traceOutput = (event.metadata as { output?: TraceContentRef }).output;
        },
      });
      expect(turn.status).toBe("completed");
      expect(traceOutput?.contentRef).toBeDefined();
      const full = (await turn.session.traceContent!.read(traceOutput!.contentRef!)).text();
      expect(full).toContain(`FIRST ${"x".repeat(900_000)} LAST`);
      expect(execute).toHaveBeenCalledTimes(1);
      const second = model.doGenerateCalls[1]!.prompt;
      expect(second.map(message => message.role)).toContain("assistant");
      const result = JSON.stringify(second);
      const callParts = second.flatMap(message => typeof message.content === "string" ? [] :
        (message.content as { type: string; toolCallId?: string }[]).filter(part => part.toolCallId === "call-1"));
      expect(callParts.filter(part => part.type === "tool-call")).toHaveLength(1);
      expect(callParts.filter(part => part.type === "tool-result")).toHaveLength(1);
      expect(result).toContain(current);
      expect(result).toContain("FIRST ");
      expect(result).toContain(" LAST");
      expect(result).toMatch(/\d+ tokens left out here; the full result is in the trace\./);
      expect((await store.list!()).at(-1)?.afterTokens).toBeLessThanOrEqual(128_000);
    });
  });

  it("recovers on the first provider refusal, records the learned limit, and leaves a second refusal terminal", async () => {
    await withTempDir(async dataDir => {
      const generate = vi.fn<Generate>().mockRejectedValueOnce(overflow()).mockResolvedValueOnce(reply)
        .mockRejectedValueOnce(overflow(700)).mockRejectedValueOnce(new Error("input too long again"));
      const { harness, model, store } = fixture({ dataDir, generate, contextPolicy: { compressAt: "100%", keepRecentTokens: 0, summaries: false } });
      const messages = [...history(12, "x".repeat(450)), ui(99, "user", current)];
      const learned: unknown[] = [];
      expect((await generateHarness({ harness, session: "s", messages, onEvent: event => {
        if (event.type === "harness.context.learned_limit") learned.push(event.metadata);
      } })).status).toBe("completed");
      expect(learned).toEqual([{ sessionId: "s", modelId: "scripted", providerId: "fixture", tokens: 1200 }]);
      const [first, retried] = model.doGenerateCalls;
      expect(JSON.stringify(retried!.prompt)).toContain("earlier messages were left out");
      expect(JSON.stringify(retried!.prompt)).toContain(current);
      expect(JSON.stringify(retried!.prompt).length).toBeLessThan(JSON.stringify(first!.prompt).length);
      expect(await store.learnedLimit!({ sessionId: "s", modelId: "scripted", providerId: "fixture" })).toBe(1200);
      expect(await store.learnedLimit!({ sessionId: "different", modelId: "scripted", providerId: "fixture" })).toBeUndefined();
      await expect(generateHarness({ harness, session: "s", messages: [...messages, ui(100, "user", "new " + current)] }))
        .rejects.toThrow("input too long again");
      expect(model.doGenerateCalls).toHaveLength(4);
      expect(JSON.stringify(model.doGenerateCalls[2]!.prompt).length).toBeLessThan(JSON.stringify(first!.prompt).length);
    });
  });

  it("retries a later failed provider step without replaying a completed tool", async () => {
    await withTempDir(async dataDir => {
      const execute = vi.fn(async () => "results ".repeat(1500));
      const { harness, model } = fixture({
        dataDir, contextPolicy: { summaries: false },
        generate: vi.fn<Generate>().mockResolvedValueOnce(round).mockRejectedValueOnce(overflow()).mockResolvedValueOnce(reply),
        tools: { lookup: tool({ description: "Fixture", inputSchema: z.object({}), execute }) },
      });
      expect((await generateHarness({ harness, session: "s", prompt: current })).status).toBe("completed");
      expect(model.doGenerateCalls).toHaveLength(3);
      expect(execute).toHaveBeenCalledTimes(1);
      const retried = JSON.stringify(model.doGenerateCalls[2]!.prompt);
      expect(retried).toContain(current);
      expect(retried.match(/call-1/g)).toHaveLength(2);
      expect(retried).toContain("tokens left out here");
    });
  });

  it("retries an early provider stream error without sending the rejected stream to the consumer", async () => {
    await withTempDir(async dataDir => {
      const streamModel = vi.fn<Stream>().mockResolvedValueOnce(scriptedStream({ type: "error", error: overflow() }))
        .mockResolvedValueOnce(scriptedStream({ type: "text-start", id: "ok" }, { type: "text-delta", id: "ok", delta: "recovered" }, { type: "text-end", id: "ok" }));
      const { harness, model } = fixture({ dataDir, stream: streamModel, contextPolicy: { summaries: false, keepRecentTokens: 0 } });
      const turn = streamHarness({ harness, session: "s", messages: [...history(12, "x".repeat(450)), ui(99, "user", current)] });
      const chunks = [];
      for await (const chunk of turn.toUIMessageStream()) chunks.push(chunk);
      expect((await turn.finished).status).toBe("completed");
      expect(JSON.stringify(chunks)).toContain("recovered");
      expect(JSON.stringify(chunks)).not.toContain("maximum context length");
      expect(model.doStreamCalls).toHaveLength(2);
    });
  });

  it("delivers a late provider stream error without restarting after visible output", async () => {
    await withTempDir(async dataDir => {
      const { harness, model, store } = fixture({
        dataDir, stream: async () => scriptedStream(
          { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "partial" }, { type: "text-end", id: "t" },
          { type: "error", error: overflow() },
        ),
      });
      const turn = streamHarness({ harness, session: "s", prompt: current });
      const chunks = [];
      for await (const chunk of turn.toUIMessageStream()) chunks.push(chunk);
      await expect(turn.finished).rejects.toThrow("maximum context length");
      expect(JSON.stringify(chunks)).toContain("partial");
      expect(model.doStreamCalls).toHaveLength(1);
      expect(await store.learnedLimit!({ sessionId: "s", modelId: "scripted", providerId: "fixture" })).toBe(1200);
    });
  });
});

it("recognizes provider overflow codes, extracts comma-separated limits, and excludes rate limits", () => {
  expect(providerContextOverflow({ code: "context_length_exceeded", message: "maximum context length is 32,768 tokens" })).toEqual({ limit: 32768 });
  expect(providerContextOverflow({ statusCode: 413 })).toEqual({});
  expect(providerContextOverflow(new Error("Input length (265330) exceeds model's maximum context length (262144)."))).toEqual({ limit: 262144 });
  expect(providerContextOverflow(new Error("Range of input length should be [1, 8192]"))).toEqual({ limit: 8192 });
  expect(providerContextOverflow(new Error("Prompt is too long: 15120 tokens > 14000 maximum."))).toEqual({ limit: 14000 });
  expect(providerContextOverflow(new Error("Rate limit exceeded: tokens per minute"))).toBeUndefined();
  expect(providerContextOverflow({ statusCode: 429, message: "maximum context length is 8000 tokens" })).toBeUndefined();
});

it("keeps the call and every result together with the current request when dropping older rounds", async () => {
  await withTempDir(async dataDir => {
    const toolRound = (ids: string[]): ModelMessage[] => [
      { role: "assistant", content: ids.map(id => ({ type: "tool-call", toolCallId: id, toolName: "lookup", input: {} })) },
      ...ids.map((id): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "lookup",
        output: { type: "error-text", value: id === "old" ? "transient error ".repeat(700) : `reply ${id}` } }] })),
    ];
    const { harness, model } = fixture({ dataDir, window: 2000, contextPolicy: { summaries: false, keepRecentTokens: 0 } });
    const messages: ModelMessage[] = [{ role: "user", content: current }, ...toolRound(["old"]), ...toolRound(["new-one", "new-two"])];
    await generateHarness({ harness, session: "s", prompt: current, prepareStep: async () => ({ messages }) });
    const sent = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(sent).toContain("2 earlier messages were left out.");
    expect(sent).toContain(current);
    expect(sent.match(/new-one/g)).toHaveLength(3);
    expect(sent.match(/new-two/g)).toHaveLength(3);
    expect(sent).not.toContain('"toolCallId":"old"');
  });
});
