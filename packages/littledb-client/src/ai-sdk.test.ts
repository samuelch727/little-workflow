import * as ai6 from "ai6";
import { MockLanguageModelV3 } from "ai6/test";
import { embed, generateText, registerTelemetry, isStepCount, streamText, tool, ToolLoopAgent } from "ai";
import { MockEmbeddingModelV4, MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type AISDKTurn, feedbackId, hashUserId, redactStrings } from "./index.js";
import { testLittleDB } from "./testing.js";

const usage = { inputTokens: { total: 20, noCache: 12, cacheRead: 8, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const text = (words: string) => ({ content: [{ type: "text" as const, text: words }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });
const call = { content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "find_order", input: '{"id":"B-100"}' }], finishReason: { unified: "tool-calls" as const, raw: "tool" }, usage, warnings: [] };
const tools = { find_order: tool({ inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => ({ id, title: "The Long Hedge" }) }) };
const model = (...answers: (typeof call | ReturnType<typeof text>)[]) => new MockLanguageModelV4({ modelId: "helpdesk-1", doGenerate: answers });
const streamed = (words: string) => new MockLanguageModelV4({
  modelId: "helpdesk-1",
  doStream: async () => ({ stream: simulateReadableStream({ chunks: [
    { type: "stream-start", warnings: [] }, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: words }, { type: "text-end", id: "1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ] }) }),
});
const bootstrap = { system: "You are the help desk." };

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const generate = (sdk: 6 | 7, turn: AISDKTurn<typeof bootstrap>, messages: { role: "user" | "assistant"; content: string }[], ...answers: Parameters<typeof model>) => {
  if (sdk === 6) {
    return ai6.generateText({
      model: new MockLanguageModelV3({ modelId: "helpdesk-1", doGenerate: answers }),
      system: turn.content.system, messages, stopWhen: ai6.stepCountIs(5), experimental_telemetry: turn.experimental_telemetry,
      tools: { find_order: ai6.tool({ inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => ({ id, title: "The Long Hedge" }) }) },
    });
  }
  return generateText({ model: model(...answers), instructions: turn.content.system, messages, tools, stopWhen: isStepCount(5), telemetry: turn.telemetry });
};

async function runTool(sdk: 6 | 7, turn: AISDKTurn<typeof bootstrap>, execute: () => Promise<unknown>) {
  const inputSchema = z.object({ id: z.string() });
  if (sdk === 6) {
    await ai6.generateText({
      model: new MockLanguageModelV3({ doGenerate: [call, text("Done.")] }), prompt: "List", stopWhen: ai6.stepCountIs(2),
      experimental_telemetry: turn.experimental_telemetry, tools: { find_order: ai6.tool({ inputSchema, execute }) },
    });
  } else {
    await generateText({
      model: model(call, text("Done.")), prompt: "List", stopWhen: isStepCount(2),
      telemetry: turn.telemetry, tools: { find_order: tool({ inputSchema, execute }) },
    });
  }
}

/** The runs as LittleDB shows them: it takes the request, the reply and the status from the root span. */
const runs = (t: ReturnType<typeof testLittleDB>) => [...t.traces.values()].map((trace) => {
  const { input, output, status } = t.spansOf(trace.id).find((span) => span.parentId === undefined)!;
  return { ...trace, input, output, status };
});

describe("db.aiSDK", () => {
  it.each([6, 7] as const)("SDK %i records two replies of one chat with tools, model, tokens and version, and a thumb on the first", async (sdk) => {
    const t = testLittleDB();
    const helpdesk = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const reply = async (id: string, messages: { role: "user" | "assistant"; content: string }[], ...answers: Parameters<typeof model>) => {
      const turn = await helpdesk.turn({ id, sessionId: "s1", userId: hashUserId("customer-7") });
      return generate(sdk, turn, messages, ...answers);
    };
    await reply("r1", [{ role: "user", content: "Where is B-100?" }], call, text("On its way."));
    await reply("r2", [{ role: "user", content: "Where is B-100?" }, { role: "assistant", content: "On its way." }, { role: "user", content: "Can I return it?" }], text("Yes."));
    await t.db.feedback({ traceId: "r1", userId: hashUserId("customer-7"), id: feedbackId(hashUserId("customer-7"), "r1"), thumbs: "down", comment: "Too short" });
    await t.db.shutdown();

    expect(runs(t).map(({ id, sessionId, harness, kind, environment, input, output, status }) => ({ id, sessionId, harness, kind, environment, input, output, status }))).toEqual([
      { id: "r1", sessionId: "s1", harness: "helpdesk", kind: "turn", environment: "production", input: "Where is B-100?", output: "On its way.", status: "ok" },
      { id: "r2", sessionId: "s1", harness: "helpdesk", kind: "turn", environment: "production", input: "Can I return it?", output: "Yes.", status: "ok" },
    ]);
    expect(t.traces.get("r1")!.versionId).toBeTruthy();
    expect(JSON.stringify([...t.traces.values()])).not.toContain("customer-7");
    const spans = t.spansOf("r1");
    expect(spans.map((span) => [span.id, span.type, span.name, span.status])).toEqual([
      ["turn", "agent", "helpdesk", "ok"], ["llm:0", "llm", "helpdesk-1", "ok"], ["tool:c1", "tool", "find_order", "ok"], ["llm:1", "llm", "helpdesk-1", "ok"],
    ]);
    expect(spans[1]).toMatchObject({ provider: "mock-provider", usage: { inputTokens: 12, cacheReadTokens: 8, outputTokens: 5 },
      input: { system: bootstrap.system, messages: [{ role: "user", content: "Where is B-100?" }] }, output: { text: "", toolCalls: [{ toolName: "find_order", input: { id: "B-100" } }] } });
    expect(spans[2]).toMatchObject({ input: { id: "B-100" }, output: { title: "The Long Hedge" }, attributes: { toolCallId: "c1" } });
    // LittleDB rebuilds a follow-up's chat from its first model call (packages/core turn-rerun.ts).
    expect(t.spansOf("r2")[1]!.input).toMatchObject({ messages: [{ role: "user", content: "Where is B-100?" }, { role: "assistant", content: "On its way." }, { role: "user", content: "Can I return it?" }] });
    expect([...t.scores.values()]).toEqual([expect.objectContaining({ traceId: "r1", value: 0, comment: "Too short" })]);
  });

  it("records a streamed reply and an agent, and leaves registered integrations running", async () => {
    const seen: string[] = [];
    vi.stubGlobal("AI_SDK_TELEMETRY_INTEGRATIONS", []);
    registerTelemetry({ onStart: () => { seen.push("start"); }, onEnd: () => { seen.push("end"); } });
    const t = testLittleDB();
    const helpdesk = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const one = await helpdesk.turn({ sessionId: "s" });
    await streamText({ model: streamed("Hello."), prompt: "Hi", telemetry: one.telemetry }).consumeStream();
    const two = await helpdesk.turn({ sessionId: "s" });
    const agent = new ToolLoopAgent({ model: model(call, text("Found it.")), instructions: two.content.system, tools, telemetry: two.telemetry });
    await agent.generate({ prompt: "Where is B-100?" });
    await t.db.flush();
    expect(runs(t).map((trace) => [trace.input, trace.output, trace.status])).toEqual([["Hi", "Hello.", "ok"], ["Where is B-100?", "Found it.", "ok"]]);
    expect(seen).toEqual(["start", "end", "start", "end"]);
  });

  it("closes a failed, a stopped and an app-failed reply as errors", async () => {
    const t = testLittleDB();
    const helpdesk = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const broken = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("no credit"); } });
    const one = await helpdesk.turn({ id: "failed" });
    await expect(generateText({ model: broken, prompt: "Hi", telemetry: one.telemetry, maxRetries: 0 })).rejects.toThrow("no credit");
    const stop = new AbortController();
    const two = await helpdesk.turn({ id: "stopped" });
    const slow = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunkDelayInMs: 20, chunks: [
      { type: "stream-start", warnings: [] }, { type: "text-start", id: "1" }, ...Array.from({ length: 20 }, () => ({ type: "text-delta" as const, id: "1", delta: "word " })),
    ] }) }) });
    const stream = streamText({ model: slow, prompt: "Hi", telemetry: two.telemetry, abortSignal: stop.signal, onError: () => {} });
    setTimeout(() => stop.abort(), 60);
    await stream.consumeStream();
    const three = await helpdesk.turn({ id: "app" });
    three.fail(new Error("the page went away"));
    await t.db.flush();
    expect(["failed", "stopped", "app"].map((id) => t.spansOf(id).map((span) => [span.type, span.status, span.error?.message]))).toEqual([
      [["agent", "error", undefined], ["llm", "error", "no credit"]],
      [["agent", "error", undefined], ["llm", "error", "Stopped before the reply was finished."]],
      [["agent", "error", undefined], ["event", "error", "the page went away"]],
    ]);
  });

  it.each([6, 7] as const)("SDK %i honors the client content policy and redacts every span", async (sdk) => {
    for (const options of [{ captureContent: false }, { redact: redactStrings((value) => value.replaceAll("B-100", "[order]")) }]) {
      const t = testLittleDB(options);
      const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap, captureContent: true }).turn({ id: "r" });
      await generate(sdk, turn, [{ role: "user", content: "Where is B-100?" }], call, text("B-100 is on its way."));
      await t.db.flush();
      expect(t.spansOf("r").map((span) => span.type)).toEqual(["agent", "llm", "tool", "llm"]);
      expect(JSON.stringify([...t.traces.values(), ...t.spansOf("r")])).not.toContain("B-100");
      expect(t.spansOf("r")[0]?.output).toEqual(options.redact ? "[order] is on its way." : undefined);
      expect(t.spansOf("r")[1]?.usage?.outputTokens).toBe(5);
      if (!options.redact) expect(t.spansOf("r").every((span) => span.input === undefined && span.output === undefined)).toBe(true);
    }
  });

  it("tries a candidate on a recorded chat with the app's own answer function", async () => {
    const t = testLittleDB();
    const helpdesk = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const ran: unknown[] = [];
    const input = { messages: [{ role: "user", text: "Where is B-100?" }, { role: "assistant", text: "On its way." }, { role: "user", text: "Can I return it?" }] };
    t.queueRun({
      runId: "run_1", experimentId: "exp_1", repetition: 0, leaseUntil: new Date(Date.now() + 60_000).toISOString(), traceId: "run-trace", tools: "safe",
      subject: { kind: "harness", slug: "helpdesk" }, version: { id: "ver_c", number: 2, content: { system: "CANDIDATE" } }, item: { id: "item_1", input, expected: null, metadata: null },
      pins: [{ kind: "harness", slug: "helpdesk", versionId: "ver_c", content: { system: "CANDIDATE" } }],
    });
    const worker = helpdesk.evalWorker({ safeRuns: true, answer: async (messages, run) => {
      const turn = await helpdesk.turn({ sessionId: "x" });
      ran.push(turn.content.system, messages);
      return (await generateText({ model: model(text("Yes.")), instructions: turn.content.system, messages, telemetry: turn.telemetry, abortSignal: run.signal })).text;
    } });
    expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(ran).toEqual(["CANDIDATE", [{ role: "user", content: "Where is B-100?" }, { role: "assistant", content: "On its way." }, { role: "user", content: "Can I return it?" }]]);
    expect(runs(t)).toEqual([expect.objectContaining({ kind: "experiment", environment: "experiment", output: "Yes." })]);
  });
});

describe("one reply across AI SDK calls", () => {
  it("records one typed failure between steps, even if the app reports it too, then allows recovery", async () => {
    const t = testLittleDB({ redact: redactStrings((value) => value.replaceAll("B-100", "[order]")) });
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const error = Object.assign(new RangeError("over budget for B-100"), { headers: { private: "envelope-marker" } });
    await expect(generateText({
      model: model(call, text("Done.")), prompt: "Hi", tools, stopWhen: isStepCount(2), telemetry: turn.telemetry,
      prepareStep: ({ stepNumber }) => { if (stepNumber === 1) throw error; return {}; },
    }).catch((caught) => { turn.fail(caught); throw caught; })).rejects.toBe(error);
    await t.db.flush();
    const [root, ...children] = t.spansOf("reply");
    expect(root?.status).toBe("error");
    expect(root?.error).toBeUndefined();
    const errors = children.filter((span) => span.error);
    expect(errors).toEqual([expect.objectContaining({
      parentId: root!.id, type: "event", status: "error", error: { type: "RangeError", message: "over budget for [order]" },
    })]);
    expect(errors[0]!.endTime).toBe(errors[0]!.startTime);
    await generate(7, turn, [{ role: "user", content: "Retry" }], text("Recovered"));
    turn.fail(error); // A delayed report of the same failure must not undo recovery.
    await t.db.shutdown();
    expect(t.spansOf("reply")[0]).toMatchObject({ status: "ok", output: "Recovered" });
    expect(t.spansOf("reply")[0]?.error).toBeUndefined();
    expect(JSON.stringify(t.requests)).not.toMatch(/B-100|envelope-marker/);
  });

  it("keeps errors before and after calls distinct, with their types and without their envelopes", async () => {
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const first = Object.assign(new Error("failed ldb_abcdefghijklmnopqrstuvwxyz"), {
      name: "AI_APICallError", cause: new Error("cause-marker"), response: { body: "body-marker" },
    });
    turn.fail(first);
    turn.fail(first);
    await generate(7, turn, [{ role: "user", content: "Retry" }], text("Done."));
    turn.fail(new TypeError("bad reply"));
    await t.db.shutdown();
    const [root, ...children] = t.spansOf("reply");
    expect(root?.status).toBe("error");
    expect(root?.error).toBeUndefined();
    expect(children.filter((span) => span.type === "event").map((span) => span.error)).toEqual([
      { type: "AI_APICallError", message: "failed [redacted]" }, { type: "TypeError", message: "bad reply" },
    ]);
    expect(JSON.stringify(t.requests)).not.toMatch(/marker|ldb_abcdefghijklmnopqrstuvwxyz/);
  });

  it.each([6, 7] as const)("SDK %i records mid-stream failures through streamText onError once", async (sdk) => {
    const t = testLittleDB({ redact: redactStrings((value) => value.replaceAll("B-100", "[order]")) });
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "cut" });
    const error = new TypeError("interrupted B-100");
    const doStream = async () => ({ stream: simulateReadableStream({ chunks: [
      { type: "stream-start" as const, warnings: [] }, { type: "text-start" as const, id: "1" },
      { type: "text-delta" as const, id: "1", delta: "Hel" }, { type: "error" as const, error },
    ] }) });
    const onError = vi.fn(({ error }: { error: unknown }) => turn.fail(error));
    if (sdk === 6) {
      await ai6.streamText({ model: new MockLanguageModelV3({ doStream }), prompt: "Hi", experimental_telemetry: turn.experimental_telemetry, onError }).consumeStream();
    } else {
      await streamText({ model: new MockLanguageModelV4({ doStream }), prompt: "Hi", telemetry: turn.telemetry, onError }).consumeStream();
    }
    turn.fail(error);
    await t.db.shutdown();
    expect(onError).toHaveBeenCalledOnce();
    expect(t.spansOf("cut").map((span) => [span.type, span.status, span.error])).toEqual([
      ["agent", "error", undefined], ["llm", "error", { type: "TypeError", message: "interrupted [order]" }],
    ]);
    expect(JSON.stringify(t.requests)).not.toContain("B-100");
  });

  it.each([6, 7] as const)("SDK %i keeps the first input and last nonempty call's words and updates the end time", async (sdk) => {
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const ask = (prompt: string, answer: string) => generate(sdk, turn, [{ role: "user", content: prompt }], text(answer));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_900_000_000_000);
    await ask("Where?", "Checking.");
    await t.db.flush();
    const first = t.spansOf("reply")[0]!;
    expect(first.output).toBe("Checking.");
    vi.setSystemTime(1_900_000_001_000);
    await ask("Rephrase", "Here.");
    vi.setSystemTime(1_900_000_002_000);
    await ask("Check", "");
    await t.db.shutdown();
    const [root, ...calls] = t.spansOf("reply");
    expect(root).toMatchObject({ input: "Where?", output: "Here.", status: "ok", endTime: new Date(1_900_000_002_000).toISOString() });
    expect(root!.endTime! > first.endTime!).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("nests model and tool calls by callId even when the SDK reuses a toolCallId", async () => {
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const execute = vi.fn(async () => {
      await generateText({ model: model(call, text("Private lookup.")), prompt: "Find it", tools, stopWhen: isStepCount(2), telemetry: turn.telemetry });
      await t.db.flush();
      return "Found";
    });
    const result = await generateText({
      model: model(call, text("Delivered.")), prompt: "Where?", stopWhen: isStepCount(2), telemetry: turn.telemetry,
      tools: { find_order: tool({ inputSchema: z.object({ id: z.string() }), execute }) },
    });
    expect(result.text).toBe("Delivered.");
    expect(execute).toHaveBeenCalledOnce();
    expect(t.spansOf("reply")[0]?.status).toBe("running");
    await t.db.shutdown();
    const [root, first, outer, inner, nested, last, final] = t.spansOf("reply");
    expect(root).toMatchObject({ status: "ok", output: "Delivered." });
    expect(outer).toMatchObject({ type: "tool", status: "ok", output: "Found", parentId: root!.id });
    expect(nested!.id).not.toBe(outer!.id);
    expect([inner, nested, last].map((span) => span?.parentId)).toEqual([outer!.id, outer!.id, outer!.id]);
    expect([first, final].map((span) => span?.parentId)).toEqual([root!.id, root!.id]);
  });

  it("ignores successful and failing embeddings even while a text call is open", async () => {
    const t = testLittleDB();
    const { telemetry } = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const unrelated = async () => {
      await embed({ model: new MockEmbeddingModelV4({ doEmbed: { embeddings: [[1]], warnings: [] } }), value: "other", telemetry });
      const broken = new MockEmbeddingModelV4({ doEmbed: async () => { throw new Error("not text"); } });
      await expect(embed({ model: broken, value: "other", telemetry, maxRetries: 0 })).rejects.toThrow("not text");
    };
    await unrelated();
    await t.db.flush();
    expect(t.traces.size).toBe(0);
    await generateText({ model: new MockLanguageModelV4({ doGenerate: async () => { await unrelated(); return text("Result"); } }), prompt: "Hi", telemetry });
    await t.db.shutdown();
    expect(t.spansOf("reply").map((span) => [span.status, span.error])).toEqual([["ok", undefined], ["ok", undefined]]);
    expect(t.spansOf("reply")[0]?.output).toBe("Result");
  });

  it.each([6, 7] as const)("SDK %i keeps failed attempts off a recovered root even across flushes", async (sdk) => {
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" });
    const doGenerate = async () => { throw new Error("offline"); };
    if (sdk === 6) {
      await expect(ai6.generateText({ model: new MockLanguageModelV3({ doGenerate }), prompt: "Help", maxRetries: 0, experimental_telemetry: turn.experimental_telemetry })
        .catch((error) => { turn.fail(error); throw error; })).rejects.toThrow("offline");
    } else {
      await expect(generateText({ model: new MockLanguageModelV4({ doGenerate }), prompt: "Help", maxRetries: 0, telemetry: turn.telemetry })).rejects.toThrow("offline");
    }
    await t.db.flush();
    const [root, attempt] = t.spansOf("reply");
    expect(root?.status).toBe("error");
    // The store retains every non-null error across upserts, even a later success.
    expect(root?.error).toBeUndefined();
    expect(attempt).toMatchObject({ status: "error", error: { message: "offline" } });
    await generate(sdk, turn, [{ role: "user", content: "Retry" }], text("Recovered"));
    await t.db.shutdown();
    expect(t.spansOf("reply")[0]).toMatchObject({ status: "ok", input: "Help", output: "Recovered" });
    expect(t.spansOf("reply")[0]?.error).toBeUndefined();
  });
});

describe("adapter boundaries", () => {
  it.each([6, 7] as const)("SDK %i keeps what a tool says about tables and files, and drops requests' headers, credentials and bytes", async (sdk) => {
    const t = testLittleDB({ redact: redactStrings((value) => value.replaceAll("B-100", "[order]")) });
    const kept = {
      table: { headers: ["訂單", "price"], rows: [["B-100", 3], ["B-101", 4]] },
      entries: [{ type: "file", name: "報告 2.txt", size: 3 }, { type: "file", path: "src/a.ts", content: "let a = 1;" }, { type: "dir", name: "src" }],
    };
    const execute = async () => ({
      ...kept,
      replies: [
        { headers: { "x-api-key": "marker", "Set-Cookie": "marker" } }, { Headers: [["x-auth", "marker"]] },
        { headers: [{ name: "set-cookie", value: "marker" }], rows: [] }, { headers: ["x-auth", "marker"] },
      ],
      files: [
        { type: "file", name: "a.txt", url: "https://files.example/?signature=marker", data: "marker", href: "marker" },
        { type: "image", image: "marker", source: { type: "base64", data: "marker" }, mediaType: "image/png" },
      ],
      bytes: new Uint8Array([231, 232]), buffer: Buffer.from("marker"), password: "marker", apiKey: "marker", refresh_token: "marker",
    });
    await runTool(sdk, await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn({ id: "reply" }), execute);
    await t.db.shutdown();
    expect(t.spansOf("reply")[2]!.output).toEqual({
      table: { headers: ["訂單", "price"], rows: [["[order]", 3], ["B-101", 4]] }, entries: kept.entries,
      replies: [{}, {}, { rows: [] }, {}], files: [{ type: "file", name: "a.txt" }, { type: "image", mediaType: "image/png" }], buffer: { type: "Buffer" },
    });
    // The next model call was sent the same output.
    expect(JSON.stringify(t.spansOf("reply")[3]!.input)).toContain("訂單");
    expect(JSON.stringify(t.requests)).not.toMatch(/marker|B-100|231,232|"0":231|109,97,114/);
  });

  it("keeps both content-off flags and suppresses detached failure details even after a per-call exclusion", async () => {
    vi.stubGlobal("AI_SDK_TELEMETRY_INTEGRATIONS", []);
    const seen: unknown[] = [];
    registerTelemetry({ onStart: ({ recordInputs, recordOutputs }) => { seen.push([recordInputs, recordOutputs]); } });
    for (const mode of ["client", "agent", "call"]) {
      const t = testLittleDB({ captureContent: mode !== "client" });
      const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap, captureContent: mode !== "agent" }).turn({ id: mode });
      const off = { recordInputs: false, recordOutputs: false };
      if (mode !== "call") {
        expect(turn.telemetry).toMatchObject(off);
        expect(turn.experimental_telemetry).toMatchObject(off);
        turn.fail(new SyntaxError("hidden before"));
      }
      await generateText({ model: model(text("hidden reply")), prompt: "hidden prompt", telemetry: mode === "call" ? { ...turn.telemetry, ...off } : turn.telemetry });
      turn.fail(new TypeError("hidden after"));
      await t.db.shutdown();
      expect(t.spansOf(mode)[0]?.status).toBe("error");
      expect(JSON.stringify(t.requests)).not.toMatch(/hidden|SyntaxError|TypeError/);
    }
    expect(seen).toEqual([[false, false], [false, false], [false, false]]);
  });

  it("lets an app keep content for its own integrations while LittleDB gets none", async () => {
    vi.stubGlobal("AI_SDK_TELEMETRY_INTEGRATIONS", []);
    const seen: unknown[] = [];
    registerTelemetry({ onStart: ({ recordInputs, recordOutputs }) => { seen.push(recordInputs, recordOutputs); } });
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap, captureContent: false }).turn();
    await generateText({ model: model(text("hidden reply")), prompt: "hidden question", telemetry: { ...turn.telemetry, recordInputs: true, recordOutputs: true } });
    await t.db.shutdown();
    expect(seen).toEqual([true, true]);
    expect(JSON.stringify(t.requests)).not.toContain("hidden");
  });

  it.each([6, 7] as const)("SDK %i still answers when the server, redactor and error handler fail", async (sdk) => {
    const onError = vi.fn(() => { throw new Error("diagnostics unavailable"); });
    const t = testLittleDB({ onError, redact: () => { throw new Error("mask failed"); } });
    t.setDown(true);
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn();
    expect(turn.content).toEqual(bootstrap);
    expect(turn.resolution.fallback).toBe("bootstrap");
    t.setDown(false);
    const result = await generate(sdk, turn, [{ role: "user", content: "Hello" }], call, text("Still here."));
    expect(result.text).toBe("Still here.");
    await t.db.shutdown();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { operation: "aiSDK" });
    expect(t.requests.every((request) => request.path !== "/v1/ingest")).toBe(true);
  });

  it("records a version 6 stream and runs the app's integration once", async () => {
    vi.stubGlobal("AI_SDK_TELEMETRY_INTEGRATIONS", []);
    const onFinish = vi.fn();
    ai6.registerTelemetryIntegration({ onFinish });
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn();
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: [
        { type: "stream-start", warnings: [] }, { type: "text-start", id: "1" },
        { type: "text-delta", id: "1", delta: "Hello!" }, { type: "text-end", id: "1" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
      ] }) }),
    });
    expect(turn.experimental_telemetry.isEnabled).toBeUndefined();
    await ai6.streamText({ model, prompt: "Hi", experimental_telemetry: turn.experimental_telemetry }).consumeStream();
    await t.db.shutdown();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(t.spansOf(turn.traceId)[0]).toMatchObject({ input: "Hi", output: "Hello!", status: "ok" });
  });

  it("keeps sessions, uninstrumented calls, request details and file bytes out of other traces", async () => {
    const t = testLittleDB();
    const agent = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const one = await agent.turn({ sessionId: "winter" });
    const two = await agent.turn({ sessionId: "summer" });
    const file = new TextEncoder().encode("sample document");
    await generateText({
      model: model(call, text("Winter.")), telemetry: one.telemetry, stopWhen: isStepCount(2),
      headers: { "X-Fictional": "header-marker" },
      messages: [{ role: "user", content: [
        { type: "text", text: "Read this" }, { type: "file", mediaType: "text/plain", data: file, filename: "note.txt" },
      ] }],
      tools: { find_order: tool({
        inputSchema: z.object({ id: z.string() }),
        execute: async () => {
          await generateText({ model: model(text("Unrelated.")), prompt: "Other" });
          await generateText({ model: model(text("Summer.")), prompt: "Summer question", telemetry: two.telemetry });
          return { title: "Snow", apiKey: "fake-marker", attachment: { type: "file", data: "file-marker" } };
        },
      }) },
    });
    await t.db.shutdown();
    const first = t.spansOf(one.traceId);
    expect(first[0]).toMatchObject({ input: "Read this", output: "Winter." });
    expect(first[1]?.input).toMatchObject({ messages: [{ role: "user", content: [
      { type: "text", text: "Read this" }, { type: "file", mediaType: "text/plain", filename: "note.txt" },
    ] }] });
    expect(t.spansOf(two.traceId)[0]).toMatchObject({ input: "Summer question", output: "Summer." });
    expect(t.spansOf(two.traceId)[1]?.parentId).toBe("turn");
    expect(JSON.stringify(first)).not.toContain("Summer");
    expect(JSON.stringify(t.requests)).not.toMatch(/Unrelated|header-marker|fake-marker|file-marker|sample document|c2FtcGxlIGRvY3VtZW50/);
  });

  it("does not capture error text or metadata when the agent opts out", async () => {
    const t = testLittleDB();
    const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap, captureContent: false }).turn({ input: "hidden", metadata: { note: "hidden" } });
    const broken = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("hidden"); } });
    await expect(generateText({ model: broken, prompt: "hidden", telemetry: turn.telemetry, maxRetries: 0 })).rejects.toThrow("hidden");
    await t.db.shutdown();
    expect(turn.telemetry).toMatchObject({ recordInputs: false, recordOutputs: false });
    expect(t.spansOf(turn.traceId).map((span) => span.status)).toEqual(["error", "error"]);
    expect(JSON.stringify(t.requests)).not.toContain("hidden");
  });

  it("answers an experiment with live tools without safeRuns, as every eval worker does", async () => {
    const t = testLittleDB();
    const agent = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    t.queueRun({
      runId: "r", experimentId: "exp", repetition: 0, leaseUntil: "2099-01-01T00:00:00.000Z", traceId: "trace", tools: "live",
      subject: { kind: "harness", slug: "helpdesk" }, version: { id: "v", number: 1, content: bootstrap },
      item: { id: "i", input: "Hi", expected: null, metadata: null },
    });
    expect(await agent.evalWorker({ answer: async () => "Hello" }).runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
    await t.db.shutdown();
  });

  it("requires safe opt-in for a safe case, and a matching pinned case, before invoking an answer", async () => {
    const t = testLittleDB();
    const agent = t.db.aiSDK({ slug: "helpdesk", bootstrap });
    const answer = vi.fn(async () => "unexpected");
    const worker = agent.evalWorker({ safeRuns: true, answer });
    expect(t.requests).toHaveLength(0);
    for (const [index, tools] of (["safe", "safe"] as const).entries()) {
      t.queueRun({
        runId: "r" + index, experimentId: "exp", repetition: 0, leaseUntil: "2099-01-01T00:00:00.000Z", traceId: "trace" + index, tools,
        subject: { kind: "harness", slug: "helpdesk" }, version: index === 1 ? null : { id: "v", number: 1, content: bootstrap },
        item: { id: "i", input: "Hi", expected: null, metadata: null },
      });
      const selected = index === 0 ? agent.evalWorker({ answer }) : worker;
      expect(await selected.runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
    }
    expect(answer).not.toHaveBeenCalled();
    await t.db.shutdown();
  });
});

it("keeps an app-reported failure even if an unfinished SDK call later returns", async () => {
  const t = testLittleDB();
  const turn = await t.db.aiSDK({ slug: "helpdesk", bootstrap }).turn();
  const unfinished = new MockLanguageModelV4({
    doGenerate: async () => {
      turn.fail(new Error("reply abandoned"));
      return text("late response");
    },
  });
  const result = await generateText({ model: unfinished, prompt: "Hello", telemetry: turn.telemetry });
  await t.db.shutdown();
  expect(result.text).toBe("late response");
  const [root, attempt] = t.spansOf(turn.traceId);
  expect(root?.status).toBe("error");
  expect(root?.output).toBeUndefined();
  expect(attempt).toMatchObject({ status: "error", error: { message: "reply abandoned" } });
});

it("honors AI SDK 7 per-call input and output exclusions across steps", async () => {
  const t = testLittleDB();
  const agent = t.db.aiSDK({ slug: "helpdesk", bootstrap });
  for (const option of ["recordInputs", "recordOutputs"] as const) {
    const turn = await agent.turn({ id: option });
    await generateText({
      prompt: "Question", tools, stopWhen: isStepCount(2), model: model(call, text("Answer")),
      telemetry: { ...turn.telemetry, [option]: false },
    });
  }
  await t.db.shutdown();
  expect(JSON.stringify(t.spansOf("recordInputs"))).not.toContain("Question");
  expect(JSON.stringify(t.spansOf("recordOutputs"))).not.toMatch(/The Long Hedge|Answer/);
});
