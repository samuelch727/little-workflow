import type { ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { Bash, InMemoryFs, type IFileSystem } from "just-bash";
import { describe, expect, it, vi } from "vitest";
import { createHarness, generateHarness, streamHarness, virtualHost } from "../index.js";
import { bashOptionsForRuntime, buildWorkspaceFs, createWorkspaceFileTools } from "../sandbox.js";

const execution = { toolCallId: "fixture", messages: [], context: {} };
const runtime = { python: false, javascript: false, network: false };

async function workspace() {
  const backing = new InMemoryFs({
    "/agent/notes.txt": "first\r\n\r\nthird\nlast",
    "/agent/repeated.txt": "aaa",
    "/types/sdk.d.ts": "declare const fixture: string;",
    "/outside/private.txt": "hidden fixture",
  });
  const spec = {
    sessionId: "fixture",
    workingDir: "/agent",
    filesystem: backing,
    mounts: [
      { mountPath: "/agent", backingPath: "/agent", mode: "rw" as const },
      { mountPath: "/types", backingPath: "/types", mode: "ro" as const },
    ],
  };
  const fs = await buildWorkspaceFs(spec, []);
  return { fs, backing, tools: createWorkspaceFileTools({ fs, workingDir: spec.workingDir }) };
}

describe("workspace file tools", () => {
  it("shares scoped files and scratch with bash in both directions", async () => {
    const { fs, tools } = await workspace();
    const bash = new Bash(bashOptionsForRuntime(fs, "/agent", runtime, { javascript: false, defenseInDepth: false }));
    expect(await bash.exec("printf 'from bash\\n' > /agent/generated.txt")).toMatchObject({ exitCode: 0 });
    expect(await tools.read.execute!({ path: "generated.txt" }, execution))
      .toEqual({ path: "/agent/generated.txt", content: "from bash\n" });
    expect(await tools.edit.execute!({ path: "generated.txt", oldText: "from bash", newText: "$& replaced" }, execution))
      .toEqual({ path: "/agent/generated.txt", ok: true });
    await tools.write.execute!({ path: "/tmp/output.txt", content: "scratch" }, execution);
    expect(await bash.exec("cat /agent/generated.txt /tmp/output.txt"))
      .toMatchObject({ exitCode: 0, stdout: "$& replaced\nscratch" });
    await tools.write.execute!({ path: "generated.txt", content: "" }, execution);
    expect(await tools.read.execute!({ path: "generated.txt" }, execution)).toMatchObject({ content: "" });
  });

  it("reads 1-based inclusive ranges with original line endings and optional endpoints", async () => {
    const { tools } = await workspace();
    expect(await tools.read.execute!({ path: "notes.txt", startLine: 2, endLine: 3 }, execution))
      .toMatchObject({ content: "\r\nthird\n" });
    expect(await tools.read.execute!({ path: "notes.txt", endLine: 1 }, execution))
      .toMatchObject({ content: "first\r\n" });
    expect(await tools.read.execute!({ path: "notes.txt", startLine: 4 }, execution))
      .toMatchObject({ content: "last" });
    await tools.write.execute!({ path: "terminal.txt", content: "last\n" }, execution);
    await expect(tools.read.execute!({ path: "terminal.txt", startLine: 2 }, execution)).rejects.toThrow(/beyond/);
  });

  it.each([{ startLine: 0 }, { endLine: 1.5 }, { startLine: 3, endLine: 2 }, { endLine: 5 }])(
    "refuses invalid line range %j", async bounds => {
      const { tools } = await workspace();
      await expect(tools.read.execute!({ path: "notes.txt", ...bounds }, execution)).rejects.toThrow();
    },
  );

  it("refuses empty, missing and overlapping edit matches without modifying the file", async () => {
    const { fs, tools } = await workspace();
    for (const [oldText, message] of [["", /too small/i], ["b", /not found/], ["aa", /more than once/]] as const) {
      await expect(tools.edit.execute!({ path: "repeated.txt", oldText, newText: "b" }, execution)).rejects.toThrow(message);
    }
    expect(await fs.readFile("/agent/repeated.txt")).toBe("aaa");
  });

  it("serializes overlapping edits and preserves a UTF-8 BOM and line endings", async () => {
    const { fs, tools } = await workspace();
    const otherTools = createWorkspaceFileTools({ fs, workingDir: "/agent" });
    await tools.write.execute!({ path: "unicode.txt", content: "\uFEFF😀 here\r\nremove\r\n" }, execution);
    await Promise.all([
      tools.edit.execute!({ path: "unicode.txt", oldText: "😀", newText: "done" }, execution),
      otherTools.edit.execute!({ path: "/agent/unicode.txt", oldText: "remove\r\n", newText: "" }, execution),
    ]);
    expect(await tools.read.execute!({ path: "unicode.txt" }, execution)).toMatchObject({ content: "\uFEFFdone here\r\n" });
  });

  it("refuses traversal, hidden backing data, symlinks, directories and unmanaged paths", async () => {
    const { backing, tools } = await workspace();
    await backing.symlink("/outside", "/agent/linked");
    for (const path of ["../outside/private.txt", "/outside/private.txt", "linked/private.txt", "/agent", "notes.txt/", "no\0file"]) {
      await expect(tools.read.execute!({ path }, execution)).rejects.toThrow();
      await expect(tools.write.execute!({ path, content: "changed" }, execution)).rejects.toThrow();
    }
    await expect(tools.write.execute!({ path: "/unmanaged.txt", content: "changed" }, execution)).rejects.toThrow();
    expect(await backing.readFile("/outside/private.txt")).toBe("hidden fixture");
    expect(await backing.exists("/unmanaged.txt")).toBe(false);
  });

  it("keeps read-only enforcement for both kinds of mutation", async () => {
    const { backing, tools } = await workspace();
    const path = "/types/sdk.d.ts";
    expect(await tools.read.execute!({ path }, execution)).toMatchObject({ content: "declare const fixture: string;" });
    await expect(tools.write.execute!({ path, content: "changed" }, execution)).rejects.toThrow(/read-only/);
    await expect(tools.edit.execute!({ path, oldText: "fixture", newText: "changed" }, execution)).rejects.toThrow(/read-only/);
    expect(await backing.readFile(path)).toBe("declare const fixture: string;");
  });

  it("refuses non-UTF-8 input without replacing invalid bytes", async () => {
    const { fs, tools } = await workspace();
    const bytes = new Uint8Array([0xff, 0x61]);
    await fs.writeFile("/agent/binary", bytes);
    await expect(tools.read.execute!({ path: "binary" }, execution)).rejects.toThrow(/UTF-8/);
    await expect(tools.edit.execute!({ path: "binary", oldText: "a", newText: "b" }, execution)).rejects.toThrow(/UTF-8/);
    expect(await fs.readFileBuffer("/agent/binary")).toEqual(bytes);
  });

  it("fails closed without a filesystem", () => {
    expect(() => createWorkspaceFileTools({ workingDir: "/agent", fs: undefined as unknown as IFileSystem }))
      .toThrow(/need a scoped just-bash filesystem/);
  });

  it("checks cancellation before filesystem calls and again before writing an edit", async () => {
    const { fs, tools } = await workspace();
    const abort = new AbortController();
    const lstat = vi.spyOn(fs, "lstat");
    const stopped = { ...execution, abortSignal: AbortSignal.abort(new Error("already stopped")) };
    await expect(tools.write.execute!({ path: "new.txt", content: "never" }, stopped)).rejects.toThrow("already stopped");
    expect(lstat).not.toHaveBeenCalled();
    const read = fs.readFileBuffer.bind(fs);
    vi.spyOn(fs, "readFileBuffer").mockImplementationOnce(async path => {
      const bytes = await read(path);
      abort.abort(new Error("stopped before edit"));
      return bytes;
    });
    await expect(tools.edit.execute!({ path: "notes.txt", oldText: "first", newText: "never" }, { ...execution, abortSignal: abort.signal }))
      .rejects.toThrow("stopped before edit");
    expect(await fs.readFile("/agent/notes.txt")).toBe("first\r\n\r\nthird\nlast");
  });
});

it.each(["generate", "stream"] as const)("opts into tools alongside bash and preserves model approval (%s)", async mode => {
  const backing = new InMemoryFs({ "/session/seed.txt": "fixture" });
  const tools = createWorkspaceFileTools({ fs: backing, workingDir: "/session" });
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  async function run(configuredTools: ToolSet, filename?: string) {
    const call = { type: "tool-call" as const, toolName: "write", toolCallId: "fixture", input: JSON.stringify({ path: filename, content: "model fixture" }) };
    const finishReason = filename
      ? { unified: "tool-calls" as const, raw: "tool-calls" }
      : { unified: "stop" as const, raw: "stop" };
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({ content: filename ? [call] : [{ type: "text", text: "done" }], finishReason, usage, warnings: [] }),
      doStream: async () => ({ stream: new ReadableStream({ start(controller) {
        if (filename) controller.enqueue(call);
        else {
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: "done" });
          controller.enqueue({ type: "text-end", id: "text" });
        }
        controller.enqueue({ type: "finish", finishReason, usage });
        controller.close();
      } }) }),
    });
    const harness = createHarness({ host: virtualHost({ fs: backing }), model, runtime, tools: configuredTools });
    const options = { harness, prompt: "Synthetic tool dispatch", stopWhen: () => true };
    if (mode === "generate") await generateHarness(options);
    else await streamHarness(options).finished;
    const calls = mode === "generate" ? model.doGenerateCalls : model.doStreamCalls;
    return calls[0]?.tools?.map(tool => tool.type === "function" ? tool.name : tool.id) ?? [];
  }
  const defaultNames = await run({});
  expect(defaultNames).toContain("bash");
  expect(defaultNames.filter(name => Object.hasOwn(tools, name))).toEqual([]);
  expect(await run(tools, "allowed.txt")).toEqual(expect.arrayContaining(["bash", "read", "write", "edit"]));
  expect(await backing.readFile("/session/allowed.txt")).toBe("model fixture");
  const needsApproval = vi.fn(() => true);
  await run({ ...tools, write: { ...tools.write, needsApproval } }, "pending.txt");
  expect(needsApproval).toHaveBeenCalledOnce();
  expect(await backing.exists("/session/pending.txt")).toBe(false);
});
