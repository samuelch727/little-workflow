import type { UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";
import { createHarness } from "../create-harness.js";
import { localHost } from "../local-host/index.js";
import { justBashSandbox } from "../runtime/just-bash-runtime.js";
import { withTempDir } from "../test/temp.js";
import type { FileWriter } from "../types.js";
import { generateHarness } from "./generate-harness.js";
import { placeMessageFiles } from "./message-files.js";
import { streamHarness } from "./stream-harness.js";

// A zip with one file, note.txt: "from the zip".
const ZIP = "data:application/zip;base64,UEsDBAoAAAAAAGJCnl1NPwKJDQAAAA0AAAAIAAAAbm90ZS50eHRmcm9tIHRoZSB6aXAKUEsBAh4DCgAAAAAAYkKeXU0/AokNAAAADQAAAAgAAAAAAAAAAQAAAKSBAAAAAG5vdGUudHh0UEsFBgAAAAABAAEANgAAADMAAAAAAA==";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const stop = { unified: "stop", raw: "stop" } as const;
const call = { unified: "tool-calls", raw: "tool_calls" } as const;

const message = (...parts: UIMessage["parts"]): UIMessage => ({ id: "m1", role: "user", parts });
const file = (url: string, mediaType: string, filename?: string) =>
  ({ type: "file" as const, url, mediaType, ...(filename === undefined ? {} : { filename }) });
const data = (text: string, type = "application/octet-stream") => `data:${type};base64,${Buffer.from(text).toString("base64")}`;

function memoryFiles() {
  const held = new Map<string, Buffer>();
  let writes = 0;
  const files = {
    read: async (path: string) => {
      const content = held.get(path);
      if (content === undefined) throw new Error("not found");
      return { path, content };
    },
    write: async (path: string, content: Uint8Array) => {
      writes += 1;
      held.set(path, Buffer.from(content));
      return { path };
    },
  } as unknown as FileWriter;
  return { files, held, writes: () => writes };
}

const texts = (messages: UIMessage[]) => messages.flatMap(({ parts }) => parts.map((part) => part.type === "text" ? part.text : part.type));

/** Opens the zip at the path that the message names, then answers. */
function agent(dir: string, bash = true) {
  const prompts: unknown[] = [];
  const bashCall = (prompt: unknown) => {
    const path = /\/session\/user-input\/[^\]\\"]+/u.exec(JSON.stringify(prompt))?.[0];
    return { type: "tool-call" as const, toolCallId: "call_1", toolName: "bash", input: JSON.stringify({ command: `unzip -p '${path}' note.txt` }) };
  };
  const model = new MockLanguageModelV3({
    provider: "test", modelId: "test-model",
    doGenerate: async ({ prompt }) => {
      prompts.push(prompt);
      return prompts.length === 1 && bash
        ? { content: [bashCall(prompt)], finishReason: call, usage, warnings: [] }
        : { content: [{ type: "text", text: "Done." }], finishReason: stop, usage, warnings: [] };
    },
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const chunks: any[] = prompts.length === 1 && bash
        ? [{ type: "stream-start", warnings: [] }, bashCall(prompt), { type: "finish", finishReason: call, usage }]
        : [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Done." },
          { type: "text-end", id: "t" }, { type: "finish", finishReason: stop, usage }];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const harness = createHarness({ host: localHost({ dataDir: dir, sandbox: justBashSandbox() }), model, system: "Help.", ...(bash ? {} : { runtime: { bash: false } }) });
  return { harness, prompts };
}

describe("files in a message that no model reads", () => {
  it.each(["generate", "stream"] as const)("reach the agent's shell in a %s turn", async (kind) => {
    await withTempDir(async (dir) => {
      const { harness, prompts } = agent(dir);
      const options = { harness, session: "chat", messages: [message({ type: "text", text: "What is in it?" }, file(ZIP, "application/zip", "客戶 名單.zip"))] };
      if (kind === "generate") await generateHarness(options);
      else await streamHarness(options).finished;
      expect(JSON.stringify(prompts[0])).toContain("[Attached file \\\"客戶 名單.zip\\\" (application/zip, 127 bytes): /session/user-input/客戶 名單.zip]");
      expect(JSON.stringify(prompts[1])).toContain("from the zip");
    });
  });

  it("are named, not saved, for an agent without a shell", async () => {
    await withTempDir(async (dir) => {
      const { harness, prompts } = agent(dir, false);
      await generateHarness({ harness, session: "chat", messages: [message(file(ZIP, "application/zip", "a.zip"))] });
      expect(JSON.stringify(prompts[0])).toContain("you have no shell, so you can't open it.");
    });
  });

  it("leaves what a model reads, and stored references, in the message", async () => {
    const { files, writes } = memoryFiles();
    const messages = [
      message(file(data("x"), "image/png"), file(data("x"), "application/pdf"), file(data("x"), "text/csv")),
      message(file(`littledb-file:${"a".repeat(64)}`, "application/octet-stream"), file("https://example.com/a.zip", "application/zip")),
    ];
    expect(await placeMessageFiles(messages, { files, bash: true, write: true })).toEqual(messages);
    expect(writes()).toBe(0);
  });

  it("keeps two files with one name apart, and writes a file once", async () => {
    const { files, held, writes } = memoryFiles();
    const messages = [
      message(file(data("one"), "application/zip", "a.zip"), file(data("two"), "application/zip", "a.zip")),
      message(file(data("one"), "application/zip", "a.zip"), file("data:application/json,%7B%22a%22:%22%E7%8E%8B王%22%7D", "application/json", "../../.x.json"), file(data(""), "font/woff2")),
    ];
    const first = texts(await placeMessageFiles(messages, { files, bash: true, write: true }));
    const paths = first.map((text) => /: (\/[^\]]+)\]$/u.exec(text)?.[1]);
    expect(paths).toEqual([
      "/session/user-input/a.zip", expect.stringMatching(/^\/session\/user-input\/a-[0-9a-f]{8}\.zip$/u), "/session/user-input/a.zip",
      "/session/user-input/_.._.x.json", "/session/user-input/file",
    ]);
    expect(paths.map((path) => held.get(path!)?.toString())).toEqual(["one", "two", "one", '{"a":"王王"}', ""]);
    expect(writes()).toBe(4);
    // The next turn has the same history. Looking alone gives the same notes.
    expect(texts(await placeMessageFiles(messages, { files, bash: true, write: true }))).toEqual(first);
    expect(texts(await placeMessageFiles(messages, { files: memoryFiles().files, bash: true, write: false }))).toEqual(first);
    expect(writes()).toBe(4);
  });

  it("says when a file can't be saved", async () => {
    const { files } = memoryFiles();
    const full = { ...files, write: async () => { throw new Error("The disk is full."); } } as FileWriter;
    expect(texts(await placeMessageFiles([message(file(data("x"), "application/zip", "a.zip"))], { files: full, bash: true, write: true })))
      .toEqual(['[Attached file "a.zip" (application/zip, 1 bytes): it could not be saved for your shell: The disk is full.]']);
  });
});
