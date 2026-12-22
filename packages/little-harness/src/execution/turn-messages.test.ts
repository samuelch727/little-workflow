import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonSchema, tool, type Experimental_DownloadFunction, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createHarness } from "../create-harness.js";
import { HarnessInputError } from "../errors.js";
import { localHost } from "../local-host/local-host.js";
import { generateHarness } from "./generate-harness.js";
import { streamHarness } from "./stream-harness.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import type { HarnessEvent } from "../types.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

async function harness() {
  const dataDir = await mkdtemp(join(tmpdir(), "turn-messages-"));
  dirs.push(dataDir);
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "ok" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage,
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "0" },
            { type: "text-delta", id: "0", delta: "ok" },
            { type: "text-end", id: "0" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ]) {
            controller.enqueue(part);
          }
          controller.close();
        },
      }),
    }) as never,
  });
  return { model, harness: createHarness({ host: localHost({ dataDir }), model, runtime: { bash: false } }) };
}

function lastUserText(prompt: unknown): string {
  const messages = prompt as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  return (user?.content ?? []).map((part) => part.text ?? "").join("");
}

describe("prompt", () => {
  it("sends a plain prompt as one user message", async () => {
    const { model, harness: h } = await harness();
    const result = await generateHarness({ harness: h, session: "s", prompt: "Pre-approve APP-1001." });

    expect(result.status).toBe("completed");
    expect(lastUserText(model.doGenerateCalls[0]?.prompt)).toBe("Pre-approve APP-1001.");
  });

  it("works with streamHarness too", async () => {
    const { model, harness: h } = await harness();
    const streaming = streamHarness({ harness: h, session: "s", prompt: "Pre-approve APP-1002." });

    expect(await streaming.text).toBe("ok");
    expect((await streaming.finished).status).toBe("completed");
    expect(lastUserText(model.doStreamCalls[0]?.prompt)).toBe("Pre-approve APP-1002.");
  });

  it("refuses prompt with messages or an Input Type, and an empty prompt", async () => {
    const { harness: h } = await harness();
    await expect(
      generateHarness({
        harness: h,
        prompt: "a",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "b" }] }],
      }),
    ).rejects.toThrow("Pass `prompt` or `messages`, not both.");
    await expect(generateHarness({ harness: h, prompt: "a", type: "doc.review", input: {} })).rejects.toThrow(
      "Pass `prompt` or `type` + `input`, not both.",
    );
    await expect(generateHarness({ harness: h, prompt: "a", input: { applicationId: "APP-1" } })).rejects.toThrow(
      "Pass `prompt` or `type` + `input`, not both.",
    );
    const streaming = streamHarness({ harness: h, prompt: "a", input: { applicationId: "APP-1" } });
    await expect(streaming.finished).rejects.toThrow("Pass `prompt` or `type` + `input`, not both.");
    await expect(streaming.text).rejects.toBeInstanceOf(HarnessInputError);
    await expect(generateHarness({ harness: h, prompt: "  " })).rejects.toBeInstanceOf(HarnessInputError);
  });

  it("explains a message without parts instead of failing inside the AI SDK", async () => {
    const { harness: h } = await harness();
    await expect(
      generateHarness({ harness: h, messages: [{ role: "user", content: "hi" }] as never }),
    ).rejects.toThrow("messages[0] has no `parts`");
    const streaming = streamHarness({ harness: h, messages: [{ role: "user", content: "hi" }] as never });
    await expect(streaming.text).rejects.toThrow("messages[0] has no `parts`");
    await expect(streaming.finished).rejects.toBeInstanceOf(HarnessInputError);
  });
});

describe("chat attachment downloads", () => {
  const url = `littledb-file:${"a".repeat(64)}`;
  const filename = "fixture-private-name.pdf";
  const bytes = new TextEncoder().encode("%PDF-1.0\n%%EOF");
  const messages: UIMessage[] = [{
    id: "m-attachment", role: "user",
    parts: [{ type: "text", text: "Review this." }, { type: "file", url, filename, mediaType: "application/pdf" }],
  }];

  it.each(["generate", "stream"] as const)("gives the %s model bytes while storing only the attachment reference", async mode => {
    const { model, harness: h } = await harness();
    const downloadFile = vi.fn<Experimental_DownloadFunction>(async () => [{ data: bytes, mediaType: "application/pdf" }]);
    const events: HarnessEvent[] = [];
    const sessionLog = inMemorySessionLog();
    const options = {
      harness: h, messages, downloadFile, session: "attachment", sessionLog,
      onEvent: (event: HarnessEvent) => { events.push(event); },
    };
    if (mode === "generate") expect((await generateHarness(options)).status).toBe("completed");
    else {
      const result = streamHarness(options);
      expect(await result.text).toBe("ok");
      expect((await result.finished).status).toBe("completed");
    }

    const call = mode === "generate" ? model.doGenerateCalls[0] : model.doStreamCalls[0];
    expect(call?.prompt.find(message => message.role === "user")?.content).toContainEqual(
      expect.objectContaining({ type: "file", data: { type: "data", data: bytes }, mediaType: "application/pdf" }),
    );
    expect(downloadFile).toHaveBeenCalledExactlyOnceWith([{ url: new URL(url), isUrlSupportedByModel: false }]);
    const trace = JSON.stringify(events.filter(event => event.type === "harness.model.called"));
    const stored = JSON.stringify(sessionLog.events.find(event => event.type === "harness.model.called")?.payload);
    for (const record of [trace, stored]) {
      expect(record).toContain(url);
      expect(record).not.toContain(filename);
      expect(record).not.toContain(Buffer.from(bytes).toString("base64"));
      expect(record).not.toContain("%PDF-");
    }
    expect(messages[0]?.parts.at(-1)).toEqual({ type: "file", url, filename, mediaType: "application/pdf" });
  });

  it("refuses managed attachments with no host reader, or when the reader returns no bytes", async () => {
    const { model, harness: h } = await harness();
    await expect(generateHarness({ harness: h, messages })).rejects.toThrow("host downloadFile function");
    await expect(generateHarness({ harness: h, messages, downloadFile: async () => [null] }))
      .rejects.toThrow("An attachment could not be read.");
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("keeps an attachment echoed by a model error out of the failure trace", async () => {
    const { model, harness: h } = await harness();
    const echo = Buffer.from(bytes).toString("base64");
    vi.spyOn(model, "doGenerate").mockRejectedValue(new Error(`Model rejected ${echo}`));
    const events: HarnessEvent[] = [];
    await expect(generateHarness({
      harness: h, messages,
      downloadFile: async () => [{ data: bytes, mediaType: "application/pdf" }],
      onEvent: event => { events.push(event); },
    })).rejects.toThrow("The attachment model request failed.");
    expect(events.some(event => event.type === "harness.model.failed")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(echo);
  });

  it("distinguishes local tool errors from a subsequent model failure in an attachment turn", async () => {
    const { model, harness: base } = await harness();
    const echo = Buffer.from(bytes).toString("base64");
    const developerError = new Error(`Synthetic developer tool error: ${echo}`);
    const execute = vi.fn(async (): Promise<string> => { throw developerError; });
    const local = createHarness({
      host: base.config.host,
      model,
      runtime: { bash: false },
      memory: [{ harnessDir: "/persistent/fixture", backend: { load: () => ({ "note.md": "Synthetic note." }) } }],
      tools: { developer_lookup: tool({ inputSchema: jsonSchema<Record<string, never>>({ type: "object" }), execute }) },
    });
    const calls = [
      { id: "list-root", name: "list_files", input: { path: "/" } },
      { id: "read-missing", name: "read_file", input: { path: "/persistent/fixture/missing.txt" } },
      { id: "search-invalid", name: "search_files", input: { query: 42 } },
      { id: "list-valid", name: "list_files", input: {} },
      { id: "developer-failed", name: "developer_lookup", input: {} },
    ];
    const modelStream = vi.spyOn(model, "doStream")
      .mockResolvedValueOnce({ stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        for (const { id, name, input } of calls) {
          controller.enqueue({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) });
        }
        controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage });
        controller.close();
      } }) })
      .mockRejectedValue(new Error(`Synthetic model echoed ${echo}`));
    const result = streamHarness({
      harness: local, messages,
      downloadFile: async () => [{ data: bytes, mediaType: "application/pdf" }],
      uiMessageStream: { onError: error => error instanceof Error ? error.message : String(error) },
    });
    const chunks: unknown[] = [];
    for await (const chunk of result.toUIMessageStream()) chunks.push(chunk);
    await expect(result.finished).rejects.toThrow("The attachment model request failed.");

    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-output-error", toolCallId: "list-root", errorText: "The list_files tool failed.",
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-output-error", toolCallId: "read-missing", errorText: "The read_file tool failed.",
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-input-error", toolCallId: "search-invalid", errorText: "The search_files tool failed.",
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-output-error", toolCallId: "search-invalid", errorText: "The search_files tool failed.",
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-output-available", toolCallId: "list-valid",
      output: { files: [expect.objectContaining({ path: "/persistent/fixture/note.md" })] },
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: "tool-output-error", toolCallId: "developer-failed", errorText: "The developer_lookup tool failed.",
    }));
    expect(chunks).toContainEqual({ type: "error", errorText: "The attachment model request failed." });
    expect(JSON.stringify(chunks)).not.toContain(echo);
    expect(execute).toHaveBeenCalledOnce();
    expect(modelStream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(modelStream.mock.calls[1]?.[0].prompt)).toContain(developerError.message);
  });

  it("rejects remote URLs in a chat attachment turn before calling the host reader", async () => {
    const { model, harness: h } = await harness();
    const downloadFile = vi.fn<Experimental_DownloadFunction>();
    const mixed: UIMessage[] = [...messages, {
      id: "m-http", role: "user",
      parts: [{ type: "file", url: "https://file.example/fixture.pdf", mediaType: "application/pdf" }],
    }];
    await expect(generateHarness({ harness: h, messages: mixed, downloadFile })).rejects.toThrow("Only chat attachment references");
    expect(downloadFile).not.toHaveBeenCalled();
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});
