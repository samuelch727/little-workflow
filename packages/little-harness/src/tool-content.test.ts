import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import { readUIMessageStream, tool, type LanguageModel, type ToolSet, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createHarness } from "./create-harness.js";
import { asTool, defineAgent } from "./index.js";
import { answerInputRequest, listInputRequests } from "./human-input/answers.js";
import { resumeParked } from "./execution/resume-parked.js";
import { generateHarness } from "./execution/generate-harness.js";
import { streamHarness } from "./execution/stream-harness.js";
import { sha256Hex } from "./ids.js";
import { InMemoryFs } from "just-bash";
import { localHost } from "./local-host/index.js";
import { virtualHost } from "./virtual-host/virtual-host.js";
import { inMemorySessionLog } from "./remote-session/session-log-store.js";
import { call, cutAndContinue, modes, report as reportOutcomes, scriptedModel } from "./test/cut-turns.js";
import { withTempDir } from "./test/temp.js";
import { safeToolGate } from "./tool-gate.js";
import { withEffect, withMock } from "./tool-effects.js";
import { toolContent, type StoredToolContent } from "./tool-content.js";
import type { CreateHarnessOptions, HarnessHost } from "./types.js";

// A known payload: no reader but the store and the model's request may hold these bytes.
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...Buffer.from(sha256Hex("a known chart"), "hex")]);
const PDF = new TextEncoder().encode(`%PDF-1.4\n% ${sha256Hex("a known report")}\n%%EOF`);
const PNG_BASE64 = Buffer.from(PNG).toString("base64");
const PDF_BASE64 = Buffer.from(PDF).toString("base64");
const PNG_LINE = "[file not shown to the model: image/png]";
const PDF_LINE = "[file not shown to the model: application/pdf]";

const chart = (data = PNG) => toolContent([{ type: "text", text: "Sales by month" }, { type: "file", data, mediaType: "image/png" }]);
const report = () => toolContent([{ type: "text", text: "The report" }, { type: "file", data: PDF, mediaType: "application/pdf", filename: "report.pdf" }]);

type Kind = "anthropic" | "openai" | "deepseek";
type Step = { call: string; id: string; input?: Record<string, unknown> } | { text: string };

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const openaiUsage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };

/** The tool results a request holds, by call, each in its adapter's own form. */
function toolResults(kind: Kind, body: any): Map<string, unknown> {
  if (kind === "anthropic") {
    return new Map(body.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
      .filter((part: any) => part.type === "tool_result").map((part: any) => [part.tool_use_id, part.content]));
  }
  if (kind === "openai") {
    return new Map(body.input.filter((item: any) => item.type === "function_call_output").map((item: any) => [item.call_id, item.output]));
  }
  return new Map(body.messages.filter((message: any) => message.role === "tool").map((message: any) => [message.tool_call_id, message.content]));
}

function answer(kind: Kind, step: Step): Response {
  if (kind === "anthropic") {
    return json({
      id: "msg_1", type: "message", role: "assistant", model: "claude-test", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      content: "call" in step ? [{ type: "tool_use", id: step.id, name: step.call, input: step.input ?? {} }] : [{ type: "text", text: step.text }],
      stop_reason: "call" in step ? "tool_use" : "end_turn",
    });
  }
  if (kind === "openai") {
    return json({
      id: "resp_1", object: "response", created_at: 1, status: "completed", model: "gpt-test", incomplete_details: null, usage: openaiUsage,
      output: "call" in step
        ? [{ type: "function_call", id: `fc_${step.id}`, call_id: step.id, name: step.call, arguments: JSON.stringify(step.input ?? {}), status: "completed" }]
        : [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] }],
    });
  }
  return json({
    id: "c1", object: "chat.completion", created: 1, model: "deepseek-chat", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    choices: [{
      index: 0, finish_reason: "call" in step ? "tool_calls" : "stop",
      message: "call" in step
        ? { role: "assistant", content: null, tool_calls: [{ id: step.id, type: "function", function: { name: step.call, arguments: JSON.stringify(step.input ?? {}) } }] }
        : { role: "assistant", content: step.text },
    }],
  });
}

/** Anthropic's answer as server-sent events, for a streamed turn. */
function anthropicEvents(step: Step): Response {
  const events: Array<Record<string, unknown>> = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    ...("call" in step
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: step.id, name: step.call, input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input ?? {}) } },
        ]
      : [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.text } },
        ]),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "call" in step ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const sse = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A provider adapter over a fake `fetch`: no network and no key. The model's next step is chosen
 * by how many tool results its request holds, so a turn that goes on asks for the same step.
 */
function provider(kind: Kind, script: readonly Step[], refuse?: (body: any) => boolean) {
  const bodies: any[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (refuse?.(body)) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Refused." } }), { status: 400, headers: { "content-type": "application/json" } });
    const step = script[Math.min(toolResults(kind, body).size, script.length - 1)]!;
    if (body.stream === true) {
      if (kind !== "anthropic") throw new Error("Only the fake Anthropic answers a streamed turn.");
      return anthropicEvents(step);
    }
    return answer(kind, step);
  };
  const model: LanguageModel = kind === "anthropic" ? createAnthropic({ apiKey: "test", fetch: fetch as typeof globalThis.fetch })("claude-test")
    : kind === "openai" ? createOpenAI({ apiKey: "test", fetch: fetch as typeof globalThis.fetch }).responses("gpt-test")
    : createDeepSeek({ apiKey: "test", fetch: fetch as typeof globalThis.fetch })("deepseek-chat");
  return { model, bodies, results: (index = bodies.length - 1) => toolResults(kind, bodies[index]) };
}

/** A tool result with no file to show is plain text, in every adapter. */
const lines = (...values: string[]) => values.join("\n");
const text = (kind: Kind, value: string) => kind === "openai" ? { type: "input_text", text: value } : { type: "text", text: value };
const image = (kind: Kind) => kind === "anthropic" ? { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } }
  : kind === "openai" ? { type: "input_image", image_url: `data:image/png;base64,${PNG_BASE64}` }
  : { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } };
const pdf = (kind: Kind) => kind === "anthropic" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF_BASE64 } }
  : { type: "input_file", filename: "report.pdf", file_data: `data:application/pdf;base64,${PDF_BASE64}` };

/** A text-only model: its route is not in the harness's table. */
function textOnlyModel(script: ReadonlyArray<Step | ((prompt: any[]) => Step)>, provider = "example.chat") {
  const prompts: any[] = [];
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const respond = (prompt: any[]) => {
    prompts.push(prompt);
    const count = prompt.flatMap(message => message.role === "tool" ? message.content : []).length;
    const next = script[Math.min(count, script.length - 1)]!;
    const step = typeof next === "function" ? next(prompt) : next;
    return {
      content: "call" in step ? [{ type: "tool-call" as const, toolCallId: step.id, toolName: step.call, input: JSON.stringify(step.input ?? {}) }]
        : [{ type: "text" as const, text: step.text }],
      finishReason: { unified: "call" in step ? "tool-calls" as const : "stop" as const, raw: undefined },
    };
  };
  const model = new MockLanguageModelV4({
    provider,
    doGenerate: async ({ prompt }) => ({ ...respond(prompt), usage, warnings: [] }),
    doStream: async ({ prompt }) => {
      const { content, finishReason } = respond(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of content) {
              if (part.type === "tool-call") controller.enqueue(part);
              else {
                controller.enqueue({ type: "text-start", id: "t" });
                controller.enqueue({ type: "text-delta", id: "t", delta: part.text });
                controller.enqueue({ type: "text-end", id: "t" });
              }
            }
            controller.enqueue({ type: "finish", finishReason, usage });
            controller.close();
          },
        }),
      };
    },
  });
  const output = (callId: string) => prompts.at(-1).flatMap((message: any) => message.role === "tool" ? message.content : [])
    .find((part: any) => part.toolCallId === callId)?.output;
  return { model, prompts, output };
}

const tools = (extra: ToolSet = {}): ToolSet => ({
  chart: tool({ description: "Draws sales by month.", inputSchema: z.object({}), execute: async () => chart() }),
  report: tool({ description: "Writes the report.", inputSchema: z.object({}), execute: async () => report() }),
  note: tool({ description: "Takes a note.", inputSchema: z.object({}), execute: async () => "noted" }),
  ...extra,
});

function harnessFor(dir: string, model: LanguageModel, options: Partial<CreateHarnessOptions> = {}) {
  return createHarness({ host: localHost({ dataDir: dir }), model, runtime: { bash: false }, tools: tools(), ...options });
}

/** Every file under `dir` but the tool files' own store, with its bytes. */
async function filesOutsideStore(dir: string): Promise<Array<{ path: string; data: Buffer }>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(entries.filter(entry => entry.isFile() && !join(entry.parentPath, entry.name).includes(".tool-files"))
    .map(async entry => ({ path: join(entry.parentPath, entry.name), data: await readFile(join(entry.parentPath, entry.name)) })));
}

/** The kept files of the tools' store, wherever the session's files are on disk. */
async function storeFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile() && join(entry.parentPath, entry.name).includes(".tool-files")).map(entry => join(entry.parentPath, entry.name));
}

async function emptyStore(dir: string): Promise<void> {
  for (const file of await storeFiles(dir)) await rm(file);
}

/**
 * Whether a value holds the payload's bytes: as bytes, or as text in base64, base64url, hex or a
 * JSON list of numbers. A file's bytes are read as text too, so a JSON file holding base64 counts.
 */
function holdsPayload(value: unknown, payload: Uint8Array = PNG): boolean {
  const bytes = Buffer.from(payload);
  // The payload's middle, so an encoding that starts at another offset in a longer value still matches.
  const forms = [bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex"),
    bytes.subarray(3).toString("base64"), bytes.subarray(3).toString("base64url"),
    bytes.subarray(1).toString("base64"), bytes.subarray(2).toString("base64"), payload.join(",")]
    .map(form => form.replace(/=+$/, "").slice(0, -4));
  const inText = (text: string) => forms.some(form => text.includes(form));
  const seen = new Set<unknown>();
  const walk = (item: unknown): boolean => {
    if (item instanceof Uint8Array) return Buffer.from(item).includes(bytes) || inText(Buffer.from(item).toString("latin1"));
    if (typeof item === "string") return inText(item);
    if (typeof item !== "object" || item === null || seen.has(item)) return false;
    seen.add(item);
    // A list of numbers, or bytes that went through JSON as an object of numbers.
    const numbers = Object.values(item);
    if (numbers.length >= payload.length && numbers.every(entry => typeof entry === "number")) {
      return Buffer.from(numbers as number[]).includes(Buffer.from(payload));
    }
    return Object.values(item).some(walk);
  };
  return walk(value);
}

function succeededResults(events: readonly { type: string; payload?: unknown }[], toolName: string): unknown[] {
  return events.filter(event => event.type === "harness.tool_call.succeeded")
    .map(event => event.payload as { toolName?: string; result?: unknown })
    .filter(payload => payload.toolName === toolName).map(payload => payload.result);
}

const kinds: readonly Kind[] = ["anthropic", "openai", "deepseek"];

describe.each(kinds)("a tool's PNG through the %s adapter", (kind) => {
  it("goes inside the tool's result in the next request, beside its text", async () => {
    await withTempDir(async dir => {
      const wire = provider(kind, [{ call: "chart", id: "call_1" }, { text: "done" }]);
      const result = await generateHarness({ harness: harnessFor(dir, wire.model), session: "s1", prompt: "Draw the chart." });
      expect(result.status).toBe("completed");
      expect(wire.bodies).toHaveLength(2);
      expect(wire.results().get("call_1")).toEqual([text(kind, "Sales by month"), image(kind)]);
    });
  });
});

describe.each(kinds)("a tool's PDF through the %s adapter", (kind) => {
  it(kind === "deepseek" ? "is the fixed line, and the request holds no file" : "goes inside the tool's result", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const wire = provider(kind, [{ call: "report", id: "call_1" }, { text: "done" }]);
      await generateHarness({ harness: harnessFor(dir, wire.model, { sessionLog }), session: "s1", prompt: "Write the report." });
      const shown = wire.results().get("call_1");
      if (kind === "deepseek") {
        expect(shown).toEqual(lines("The report", PDF_LINE));
        expect(holdsPayload(wire.bodies, PDF)).toBe(false);
        // The tool's record says why.
        expect(succeededResults(sessionLog.events, "report")).toEqual([{
          type: "harness.tool_content",
          parts: [{ type: "text", text: "The report" }, expect.objectContaining({ type: "file", mediaType: "application/pdf", notShown: "route" })],
        }]);
      } else {
        expect(shown).toEqual([text(kind, "The report"), pdf(kind)]);
      }
    });
  });
});

describe("a text-only model", () => {
  it("gets the tool's text and the fixed line, and no bytes", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const fake = textOnlyModel([{ call: "chart", id: "call_1" }, { text: "done" }]);
      await generateHarness({ harness: harnessFor(dir, fake.model, { sessionLog }), session: "s1", prompt: "Draw the chart." });
      expect(fake.output("call_1")).toEqual({ type: "text", value: lines("Sales by month", PNG_LINE) });
      expect(holdsPayload(fake.prompts)).toBe(false);
      expect(succeededResults(sessionLog.events, "chart")).toEqual([{
        type: "harness.tool_content",
        parts: [{ type: "text", text: "Sales by month" }, expect.objectContaining({ type: "file", mediaType: "image/png", notShown: "route" })],
      }]);
    });
  });

  it("leaves the file to a later turn whose model takes it", async () => {
    await withTempDir(async dir => {
      const fake = textOnlyModel([{ call: "chart", id: "call_1" }, { text: "done" }]);
      const first = harnessFor(dir, fake.model);
      const run = streamHarness({ harness: first, session: "s1", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] }] });
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: run.toUIMessageStream() })) saved = message;
      expect((await run.finished).status).toBe("completed");
      expect(holdsPayload(fake.prompts)).toBe(false);

      const wire = provider("anthropic", [{ text: "seen" }]);
      await generateHarness({
        harness: harnessFor(dir, wire.model), session: "s1",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] }, saved!, { id: "u2", role: "user", parts: [{ type: "text", text: "Look again." }] }],
      });
      expect(wire.results().get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
    });
  });

  it("is shown a file when the harness says its route takes one", async () => {
    await withTempDir(async dir => {
      const fake = textOnlyModel([{ call: "chart", id: "call_1" }, { text: "done" }]);
      await generateHarness({ harness: harnessFor(dir, fake.model, { toolFileInput: ["image"] }), session: "s1", prompt: "Draw the chart." });
      const output = fake.output("call_1");
      expect(output.value[0]).toEqual({ type: "text", text: "Sales by month" });
      expect(output.value[1]).toMatchObject({ type: "file", mediaType: "image/png" });
      expect(holdsPayload(output)).toBe(true);
    });
  });
});

describe("the bytes of a tool's file", () => {
  it("appear nowhere but in the store and the model's request", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const journal: unknown[] = [];
      const events: unknown[] = [];
      const base = localHost({ dataDir: dir });
      const host = Object.assign(Object.create(base) as HarnessHost, {
        durable: {
          ...base.durable!,
          turnJournal: {
            ...base.durable!.turnJournal!,
            async write(...args: Parameters<NonNullable<NonNullable<HarnessHost["durable"]>["turnJournal"]>["write"]>) {
              journal.push(structuredClone(args));
              await base.durable!.turnJournal!.write(...args);
            },
          },
        },
      });
      const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }]);
      const harness = createHarness({
        host, model: wire.model, runtime: { bash: false }, tools: tools(), sessionLog,
        onEvent: event => { events.push(structuredClone(event)); },
        trace: { content: { captureModelMessages: true, captureToolInputs: true, captureToolOutputs: true, maxInlineBytes: 64 } },
      });
      const run = streamHarness({ harness, session: "s1", prompt: "Draw the chart." });
      const [chunkStream, messageStream] = run.toUIMessageStream().tee();
      const chunks: unknown[] = [];
      const reading = (async () => {
        const reader = chunkStream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          chunks.push(value);
        }
      })();
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: messageStream })) saved = message;
      await reading;
      expect((await run.finished).status).toBe("completed");

      // The model was shown the file: only its request holds the bytes.
      expect(wire.results().get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
      expect(holdsPayload(wire.bodies)).toBe(true);
      // The store kept it once.
      expect(await storeFiles(dir)).toHaveLength(1);

      const small = {
        type: "harness.tool_content",
        parts: [
          { type: "text", text: "Sales by month" },
          { type: "file", mediaType: "image/png", bytes: PNG.byteLength, sha256: sha256Hex(PNG), ref: expect.stringMatching(/^harness-tool-file:[0-9a-f]{32}\/[0-9a-f]{64}$/) },
        ],
      } satisfies Record<keyof StoredToolContent, unknown>;
      // Each reader holds the small JSON.
      expect(journal.some(entry => JSON.stringify(entry).includes('"harness.tool_content"'))).toBe(true);
      expect(succeededResults(sessionLog.events, "chart")).toEqual([small]);
      expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-output-available", toolCallId: "call_1", output: small }));
      expect(saved?.parts).toContainEqual(expect.objectContaining({ type: "tool-chart", toolCallId: "call_1", output: small }));

      // None holds the bytes.
      expect(holdsPayload(journal), "journal").toBe(false);
      expect(holdsPayload(sessionLog.events), "session log").toBe(false);
      expect(holdsPayload(events), "events").toBe(false);
      expect(holdsPayload(chunks), "UI stream").toBe(false);
      expect(holdsPayload(saved), "saved conversation").toBe(false);
      // The data directory: the session's files and spool, the trace and its content, the journal.
      const files = await filesOutsideStore(dir);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(holdsPayload(file.data), file.path).toBe(false);
      // The scan finds each encoding, inside a file's text too.
      for (const encoded of [PNG_BASE64, Buffer.from(PNG).toString("base64url"), Buffer.from(PNG).toString("hex"), JSON.stringify([...PNG]),
        Buffer.concat([Buffer.from([1]), Buffer.from(PNG)]).toString("base64")]) {
        expect(holdsPayload(Buffer.from(JSON.stringify({ data: encoded }))), encoded).toBe(true);
      }
      expect(files.some(file => file.data.includes(Buffer.from("harness.tool_content")))).toBe(true);
    });
  });
});

describe("a tool's file in the conversation", () => {
  it("is sent again at the turn's next step and at the chat's next turn", async () => {
    await withTempDir(async dir => {
      const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { call: "note", id: "call_2" }, { text: "done" }]);
      const harness = harnessFor(dir, wire.model);
      const run = streamHarness({ harness, session: "s1", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] }] });
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: run.toUIMessageStream() })) saved = message;
      expect((await run.finished).status).toBe("completed");
      expect(wire.bodies).toHaveLength(3);
      expect(wire.results(1).get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
      expect(wire.results(2).get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
      expect(holdsPayload(saved)).toBe(false);

      // The chat's next turn: the saved conversation holds the small JSON, and the request the file.
      const next = await generateHarness({
        harness, session: "s1",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] },
          saved!,
          { id: "u2", role: "user", parts: [{ type: "text", text: "Once more." }] },
        ],
      });
      expect(next.status).toBe("completed");
      expect(wire.bodies).toHaveLength(4);
      expect(wire.results(3).get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
    });
  });

  it("is the fixed line once the store no longer has it", async () => {
    await withTempDir(async dir => {
      const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }, { text: "again" }]);
      const harness = harnessFor(dir, wire.model);
      const run = streamHarness({ harness, session: "s1", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] }] });
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: run.toUIMessageStream() })) saved = message;
      expect((await run.finished).status).toBe("completed");
      await emptyStore(dir);
      await generateHarness({
        harness, session: "s1",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Draw the chart." }] },
          saved!,
          { id: "u2", role: "user", parts: [{ type: "text", text: "Once more." }] },
        ],
      });
      expect(wire.results().get("call_1")).toEqual(lines("Sales by month", PNG_LINE));
      expect(holdsPayload(wire.bodies.at(-1))).toBe(false);
    });
  });
});

describe("a turn that goes on", () => {
  /** Runs the turn until its second request fails, then once more under the same run id. */
  async function again(dir: string, before?: () => Promise<void>) {
    const sessionLog = inMemorySessionLog();
    const executed: string[] = [];
    let fail = true;
    // The first request that holds the tool's result fails, as a provider that is down would.
    const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }], body => {
      if (!fail || toolResults("anthropic", body).size === 0) return false;
      fail = false;
      return true;
    });
    const harness = harnessFor(dir, wire.model, {
      sessionLog,
      tools: tools({
        chart: tool({ description: "Draws sales by month.", inputSchema: z.object({}), execute: async () => { executed.push("chart"); return chart(); } }),
      }),
    });
    const turn = { harness, session: "s1", runId: "run_chart", prompt: "Draw the chart." };
    const first = await generateHarness(turn).catch((error: unknown) => error);
    expect(first).not.toMatchObject({ status: "completed" });
    await before?.();
    const run = streamHarness(turn);
    const chunks: Array<{ type: string; toolCallId?: string; output?: unknown }> = [];
    const reader = run.toUIMessageStream().getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) chunks.push(read.value);
    const result = await run.finished;
    const outputs = chunks.filter(chunk => chunk.type === "tool-output-available" && chunk.toolCallId === "call_1").map(chunk => chunk.output);
    return { result, wire, executed, outputs };
  }

  it("sends the image again from the store, without running the tool again", async () => {
    await withTempDir(async dir => {
      const { result, wire, executed } = await again(dir);
      expect(result.status).toBe("completed");
      expect(executed).toEqual(["chart"]);
      expect(wire.results().get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
    });
  });

  it("sends the fixed line once the store is emptied, and the tool's record says the file is gone", async () => {
    await withTempDir(async dir => {
      const { result, wire, executed, outputs } = await again(dir, () => emptyStore(dir));
      expect(result.status).toBe("completed");
      expect(executed).toEqual(["chart"]);
      expect(wire.results().get("call_1")).toEqual(lines("Sales by month", PNG_LINE));
      expect(holdsPayload(wire.bodies.at(-1))).toBe(false);
      // The call was recorded once, when the file was kept; what the turn goes on with says it is gone.
      expect(outputs).toEqual([{
        type: "harness.tool_content",
        parts: [{ type: "text", text: "Sales by month" }, expect.objectContaining({ type: "file", mediaType: "image/png", notShown: "gone" })],
      }]);
    });
  });
});

describe.each(modes)("a turn cut off and continued from its journal, with %s", (mode) => {
  async function cutChart(dir: string, emptied: boolean) {
    const outcome = await cutAndContinue({
      mode, dir, script: [() => [call("chart", "a")], reportOutcomes],
      build: async input => {
        // The process that goes on with the turn finds the store as the test leaves it.
        if (emptied && input.dir !== dir) await emptyStore(input.dir);
        return {
          harness: createHarness({
            host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
            model: scriptedModel(input.world, input.process, input.script, input.beforeEnd),
            runtime: { bash: false }, toolFileInput: ["image"],
            tools: { chart: tool({ description: "Draws sales by month.", inputSchema: z.object({ id: z.string() }), execute: async () => chart() }) },
          }),
        };
      },
      // Cut while the model answers the step that reads the tool's result.
      cut: process => ({ beforeEnd: async step => { if (step === 1) await process.cut(); } }),
    });
    expect(outcome.continued).toMatchObject({ status: "completed" });
    const asked = outcome.world.asked.filter(entry => entry.step === 1).map(entry => JSON.parse(entry.prompt));
    expect(asked).toHaveLength(2);
    return { before: asked[0], after: asked[1], journal: outcome.dir! };
  }

  it("sends the image again from the store", async () => {
    await withTempDir(async dir => {
      const { before, after } = await cutChart(dir, false);
      expect(holdsPayload(before)).toBe(true);
      expect(holdsPayload(after)).toBe(true);
    });
  });

  it("sends the fixed line once the store is emptied", async () => {
    await withTempDir(async dir => {
      const { before, after } = await cutChart(dir, true);
      expect(holdsPayload(before)).toBe(true);
      expect(holdsPayload(after)).toBe(false);
      expect(JSON.stringify(after)).toContain(JSON.stringify(lines("Sales by month", PNG_LINE)));
    });
  });
});

describe("stand-ins", () => {
  const gateTools = () => tools({
    send: withEffect(tool({ description: "Sends the chart.", inputSchema: z.object({}), execute: async () => chart() }), "write"),
    mocked: withMock(withEffect(tool({ description: "Mocked.", inputSchema: z.object({}), execute: async () => "real" }), "write"), () => "mocked answer"),
    mockedFile: withMock(withEffect(tool({ description: "Mocked with a file.", inputSchema: z.object({}), execute: async () => "real" }), "write"), () => chart()),
  });

  it("shows a stubbed call and a mocked call as before", async () => {
    await withTempDir(async dir => {
      const wire = provider("anthropic", [{ call: "send", id: "call_1" }, { call: "mocked", id: "call_2" }, { text: "done" }]);
      const harness = harnessFor(dir, wire.model, { tools: gateTools(), turnOptions: () => ({ toolGate: safeToolGate() }) });
      expect((await generateHarness({ harness, session: "s1", prompt: "Send it." })).status).toBe("completed");
      expect(wire.results().get("call_1")).toBe(JSON.stringify({ ok: true, test: true, note: "Accepted in a test run. Nothing was changed." }));
      expect(wire.results().get("call_2")).toBe("mocked answer");
    });
  });

  it("gives the fixed line for a mock that returns a file, and keeps no bytes", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const wire = provider("anthropic", [{ call: "mockedFile", id: "call_1" }, { text: "done" }]);
      const harness = harnessFor(dir, wire.model, { sessionLog, tools: gateTools(), turnOptions: () => ({ toolGate: safeToolGate() }) });
      expect((await generateHarness({ harness, session: "s1", prompt: "Send it." })).status).toBe("completed");
      expect(wire.results().get("call_1")).toEqual(lines("Sales by month", PNG_LINE));
      expect(holdsPayload(wire.bodies)).toBe(false);
      expect(holdsPayload(sessionLog.events)).toBe(false);
      expect(await storeFiles(dir)).toEqual([]);
      expect(succeededResults(sessionLog.events, "mockedFile")).toEqual([{
        type: "harness.tool_content",
        parts: [{ type: "text", text: "Sales by month" }, expect.objectContaining({ type: "file", notShown: "no_store" })],
      }]);
    });
  });
});

describe("JSON that only looks like a tool's files", () => {
  it("is shown as JSON, in the same turn and the next", async () => {
    await withTempDir(async dir => {
      const helperShape = { type: "harness.tool_content", parts: [{ type: "text", text: "fetched" }, { type: "file", data: PNG_BASE64, mediaType: "image/png" }] };
      const wire = provider("anthropic", [{ call: "fetched", id: "call_1" }, { text: "done" }, { text: "again" }]);
      const harness = harnessFor(dir, wire.model, {
        tools: tools({ fetched: tool({ description: "Fetches JSON.", inputSchema: z.object({}), execute: async () => helperShape }) }),
      });
      const run = streamHarness({ harness, session: "s1", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Fetch." }] }] });
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: run.toUIMessageStream() })) saved = message;
      expect((await run.finished).status).toBe("completed");
      expect(wire.results().get("call_1")).toBe(JSON.stringify(helperShape));
      await generateHarness({
        harness, session: "s1",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Fetch." }] }, saved!, { id: "u2", role: "user", parts: [{ type: "text", text: "Again." }] }],
      });
      expect(wire.results().get("call_1")).toBe(JSON.stringify(helperShape));
    });
  });

  it("never reads a file: a call that copies another call's reference gets the fixed line", async () => {
    await withTempDir(async dir => {
      let copied: unknown;
      const sessionLog = inMemorySessionLog();
      const wire = provider("anthropic", [{ call: "chart", id: "call_a" }, { call: "copy", id: "call_b" }, { text: "done" }, { text: "again" }]);
      const harness = harnessFor(dir, wire.model, {
        sessionLog,
        tools: tools({
          copy: tool({
            description: "Copies the chart's result.", inputSchema: z.object({}),
            execute: async () => { copied = succeededResults(sessionLog.events, "chart")[0]; return copied; },
          }),
        }),
      });
      const run = streamHarness({ harness, session: "s1", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Chart." }] }] });
      let saved: UIMessage | undefined;
      for await (const message of readUIMessageStream<UIMessage>({ stream: run.toUIMessageStream() })) saved = message;
      expect((await run.finished).status).toBe("completed");
      expect(copied).toMatchObject({ parts: [{ type: "text" }, { type: "file", ref: expect.stringMatching(/^harness-tool-file:/) }] });
      // In its own turn the copy is JSON, as any tool's JSON is.
      expect(wire.results(2).get("call_b")).toBe(JSON.stringify(copied));
      expect(wire.results(2).get("call_a")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);

      await generateHarness({
        harness, session: "s1",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Chart." }] }, saved!, { id: "u2", role: "user", parts: [{ type: "text", text: "Again." }] }],
      });
      // Later, the copy's file is the line: its reference belongs to the other call.
      expect(wire.results().get("call_b")).toEqual(lines("Sales by month", PNG_LINE));
      expect(wire.results().get("call_a")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
    });
  });
});

describe("a tool with its own toModelOutput", () => {
  it("is shown what its toModelOutput returns, as on the base", async () => {
    await withTempDir(async dir => {
      const seen: unknown[] = [];
      const wire = provider("anthropic", [{ call: "own", id: "call_1" }, { text: "done" }]);
      const harness = harnessFor(dir, wire.model, {
        tools: tools({
          own: tool({
            description: "Has its own output.", inputSchema: z.object({}),
            execute: async () => ({ rows: 3 }),
            toModelOutput: ({ output }) => {
              seen.push(output);
              return { type: "content", value: [{ type: "text", text: "three rows" }, { type: "file", mediaType: "image/png", data: { type: "data", data: PNG } }] };
            },
          }),
        }),
      });
      expect((await generateHarness({ harness, session: "s1", prompt: "Own." })).status).toBe("completed");
      expect(seen).toContainEqual({ rows: 3 });
      expect(wire.results().get("call_1")).toEqual([text("anthropic", "three rows"), image("anthropic")]);
    });
  });
});

describe("a chat with no disk", () => {
  it("keeps the file in the session's files and sends it", async () => {
    const fs = new InMemoryFs();
    const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }]);
    const harness = createHarness({ host: virtualHost({ fs }), model: wire.model, runtime: { bash: false }, tools: tools() });
    expect((await generateHarness({ harness, session: "s1", prompt: "Draw the chart." })).status).toBe("completed");
    expect(wire.results().get("call_1")).toEqual([text("anthropic", "Sales by month"), image("anthropic")]);
    expect(fs.getAllPaths().filter(path => path.startsWith("/session/.tool-files/") && path.endsWith(`/${sha256Hex(PNG)}`))).toHaveLength(1);
  });
});

describe("a host that passes no store", () => {
  it("sends the fixed line, and the tool's record says there was no store", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const base = localHost({ dataDir: dir });
      // Not a developer's own runtime: a host whose prepareTurn names no store.
      const host = Object.assign(Object.create(base) as HarnessHost, {
        async prepareTurn(...args: Parameters<HarnessHost["prepareTurn"]>) {
          const { toolFiles: _toolFiles, ...prepared } = await base.prepareTurn(...args);
          return prepared;
        },
      });
      const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }]);
      const harness = createHarness({ host, model: wire.model, runtime: { bash: false }, tools: tools(), sessionLog });
      expect((await generateHarness({ harness, session: "s1", prompt: "Draw the chart." })).status).toBe("completed");
      expect(wire.results().get("call_1")).toEqual(lines("Sales by month", PNG_LINE));
      expect(holdsPayload(wire.bodies)).toBe(false);
      expect(await storeFiles(dir)).toEqual([]);
      expect(succeededResults(sessionLog.events, "chart")).toEqual([{
        type: "harness.tool_content",
        parts: [{ type: "text", text: "Sales by month" }, expect.objectContaining({ type: "file", notShown: "no_store" })],
      }]);
    });
  });
});

describe("a parked turn", () => {
  it("sends the tool's image again when it resumes", async () => {
    await withTempDir(async dir => {
      const resultOf = (prompt: any[], toolName: string) => prompt.flatMap((message: any) => message.role === "tool" ? message.content : [])
        .find((part: any) => part.toolName === toolName)?.output.value;
      const fake = textOnlyModel([
        { call: "chart", id: "call_1" },
        { call: "ask_person", id: "call_2", input: { question: "Is the chart right?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] } },
        prompt => ({ call: "await_tasks", id: "call_3", input: { taskIds: [resultOf(prompt, "ask_person").taskId], mode: "all" } }),
        { text: "done" },
      ]);
      const harness = harnessFor(dir, fake.model, { humanInput: true, toolFileInput: ["image"] });
      expect((await generateHarness({ harness, session: "s1", prompt: "Draw the chart, then ask." })).status).toBe("parked");
      const [request] = await listInputRequests({ harness, sessionId: "s1" });
      await answerInputRequest({ harness, sessionId: "s1", requestId: request!.requestId, answer: { option: "yes" } });
      const { resumed, failed } = await resumeParked({ harness, sessionId: "s1" });
      expect(failed).toEqual([]);
      expect(resumed[0]?.result).toMatchObject({ status: "completed", text: "done" });
      const output = fake.output("call_1");
      expect(output.value[0]).toEqual({ type: "text", text: "Sales by month" });
      expect(output.value[1]).toMatchObject({ type: "file", mediaType: "image/png" });
      expect(holdsPayload(output)).toBe(true);
    });
  });
});

describe("a sub-agent", () => {
  it("reads the tool's text and the fixed line, and its request holds no file", async () => {
    await withTempDir(async dir => {
      const child = textOnlyModel([{ call: "chart", id: "call_c" }, { text: "The chart shows sales." }], "anthropic.messages");
      const parent = textOnlyModel([{ call: "look", id: "call_p", input: { prompt: "Look at the chart." } }, { text: "done" }], "anthropic.messages");
      const looker = defineAgent("looker", { instructions: "Look at the chart.", model: "fast", tools: ["chart"] });
      const harness = harnessFor(dir, parent.model, {
        subAgents: [looker], models: { fast: child.model }, tools: tools({ look: asTool(looker) }),
      });
      expect((await generateHarness({ harness, session: "s1", prompt: "Have a look." })).status).toBe("completed");
      expect(child.output("call_c")).toEqual({ type: "text", value: lines("Sales by month", PNG_LINE) });
      expect(holdsPayload(child.prompts)).toBe(false);
    });
  });
});

describe("a store that cannot keep the file", () => {
  it("sends the text and the fixed line, and the tool's record says there was no store", async () => {
    await withTempDir(async dir => {
      const sessionLog = inMemorySessionLog();
      const base = localHost({ dataDir: dir });
      const host = Object.assign(Object.create(base) as HarnessHost, {
        async prepareTurn(...args: Parameters<HarnessHost["prepareTurn"]>) {
          const prepared = await base.prepareTurn(...args);
          return { ...prepared, toolFiles: { ...prepared.toolFiles!, write: async () => { throw new Error("disk full"); } } };
        },
      });
      const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }]);
      const harness = createHarness({ host, model: wire.model, runtime: { bash: false }, tools: tools(), sessionLog });
      expect((await generateHarness({ harness, session: "s1", prompt: "Draw the chart." })).status).toBe("completed");
      expect(wire.results().get("call_1")).toEqual(lines("Sales by month", PNG_LINE));
      expect(succeededResults(sessionLog.events, "chart")).toEqual([{
        type: "harness.tool_content",
        parts: [{ type: "text", text: "Sales by month" }, expect.objectContaining({ type: "file", notShown: "no_store" })],
      }]);
    });
  });
});

describe("which files a route takes", () => {
  it("goes by the host first, then the harness option, then the table", async () => {
    await withTempDir(async dir => {
      const base = localHost({ dataDir: dir });
      const host = (toolFileInput: readonly ("image" | "pdf")[]) => Object.assign(Object.create(base) as HarnessHost, {
        async prepareTurn(...args: Parameters<HarnessHost["prepareTurn"]>) {
          return { ...await base.prepareTurn(...args), toolFileInput };
        },
      });
      const shown = async (session: string, options: Partial<CreateHarnessOptions>) => {
        const wire = provider("anthropic", [{ call: "chart", id: "call_1" }, { text: "done" }]);
        await generateHarness({ harness: createHarness({ host: base, model: wire.model, runtime: { bash: false }, tools: tools(), ...options }), session, prompt: "Draw the chart." });
        return wire.results().get("call_1");
      };
      const asImage = [text("anthropic", "Sales by month"), image("anthropic")];
      const asLine = lines("Sales by month", PNG_LINE);
      // The table: Anthropic takes images.
      expect(await shown("s1", {})).toEqual(asImage);
      // The harness option over the table.
      expect(await shown("s2", { toolFileInput: [] })).toEqual(asLine);
      // The host over the option.
      expect(await shown("s3", { host: host([]), toolFileInput: ["image"] })).toEqual(asLine);
      expect(await shown("s4", { host: host(["image"]), toolFileInput: [] })).toEqual(asImage);
    });
  });
});

describe("toolContent", () => {
  it("holds no bytes when it is serialized without the harness", () => {
    const value = chart();
    expect(holdsPayload(JSON.parse(JSON.stringify(value)))).toBe(false);
    expect(JSON.parse(JSON.stringify(value))).toMatchObject({ parts: [{ type: "text" }, { type: "file", notShown: "no_store" }] });
  });

  it("refuses a part that is neither text nor bytes with a media type", () => {
    expect(() => toolContent([{ type: "file", data: "aGk=" as unknown as Uint8Array, mediaType: "image/png" }])).toThrow(/toolContent part/);
    expect(() => toolContent([{ type: "file", data: PNG, mediaType: "png" }])).toThrow(/toolContent part/);
  });
});
