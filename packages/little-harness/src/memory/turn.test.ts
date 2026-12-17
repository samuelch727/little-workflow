import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { createHarness, generateHarness, localHost, streamHarness } from "../index.js";
import { withTempDir } from "../test/temp.js";
import type { PersistentDirLoadOptions } from "../types.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const stop = { unified: "stop", raw: "stop" } as const;

describe("memory in a turn", () => {
  it.each([
    { bash: false, spool: false },
    { bash: true, spool: false },
    { bash: true, spool: true },
  ])("offers search with standard tracing and spooling (bash=$bash, spool=$spool)", async ({ bash, spool }) => {
    await withTempDir(async (dataDir) => {
      const query = "syntheticlookup";
      const body = query + " synthetic match";
      const toolNames: string[][] = [];
      const events: unknown[] = [];
      const durable: unknown[] = [];
      let modelSawResult = false;
      let initialSystem = "";
      const model = new MockLanguageModelV3({
        doGenerate: async ({ prompt, tools }) => {
          toolNames.push((tools ?? []).flatMap((tool) => "name" in tool ? [tool.name] : []));
          if (toolNames.length > 1) {
            modelSawResult = JSON.stringify(prompt).includes(body);
            return { content: [{ type: "text", text: "done" }], finishReason: stop, usage, warnings: [] };
          }
          initialSystem = prompt.flatMap((message) => message.role === "system" ? [message.content] : []).join("\n");
          return {
            content: [{ type: "tool-call", toolCallId: "search", toolName: "search_files", input: JSON.stringify({ query }) }],
            finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
          };
        },
      });
      const harness = createHarness({
        model, host: localHost({ dataDir }),
        memory: {
          commit: "read-only",
          maxIndexBytes: 35,
          backend: { load: () => ({ "sample.md": `---\ndescription: Synthetic example\n---\n${body}` }) },
        },
        runtime: { bash },
        ...(spool ? { toolResultSpooling: { maxInlineBytes: 1, outputDir: "/artifacts/tool-output" } } : {}),
      });

      const result = await generateHarness({
        harness,
        prompt: "Look it up.",
        onEvent: (event) => { events.push(event); },
        sessionLog: { append: (event) => { durable.push(event); } },
      });
      expect(result.status).toBe("completed");
      expect(modelSawResult).toBe(true);
      expect(initialSystem).toContain("1 more not shown");
      expect(initialSystem).not.toContain("sample.md");
      const fileTools = ["bash", "delete_file", "list_files", "load_skill", "read_file", "search_files", "write_file"];
      expect(toolNames[0]?.filter((name) => fileTools.includes(name)).sort()).toEqual(
        bash ? ["bash", "search_files"] : fileTools.slice(1),
      );
      const event = (log: unknown[], type: string) => log.find((entry) =>
        (entry as { type?: string }).type === type);
      for (const log of [events, durable]) {
        expect(JSON.stringify(event(log, "harness.tool_call.started"))).toContain(query);
      }
      const traceOutput = event(events, "harness.tool_call.succeeded");
      const durableOutput = event(durable, "harness.tool_call.succeeded");
      if (spool) {
        expect(traceOutput).toMatchObject({ metadata: { spooled: { path: expect.stringContaining("/search_files/") } } });
        expect(durableOutput).toMatchObject({ payload: { result: { type: "harness.tool_result_file", preview: expect.stringContaining(body) } } });
      } else {
        expect(JSON.stringify(traceOutput)).toContain(body);
        expect(durableOutput).toMatchObject({ payload: { result: { matches: [{ lines: [body] }], more: 0 } } });
      }
    });
  });

  it("keeps a streamed turn's system prompt stable across messages and takes new order only from load", async () => {
    await withTempDir(async (dataDir) => {
      const systems: string[] = [];
      const loads: PersistentDirLoadOptions[] = [];
      const model = new MockLanguageModelV3({
        doStream: async ({ prompt }) => {
          systems.push(prompt.flatMap((message) => message.role === "system" ? [message.content] : []).join("\n"));
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ type: "text-start", id: "text" });
                controller.enqueue({ type: "text-delta", id: "text", delta: "done" });
                controller.enqueue({ type: "text-end", id: "text" });
                controller.enqueue({ type: "finish", finishReason: stop, usage });
                controller.close();
              },
            }),
          };
        },
      });
      let index: string[] | undefined = ["z.md", "a.md"];
      const harness = createHarness({
        model, host: localHost({ dataDir }), runtime: { bash: false },
        memory: {
          backend: {
            load: (options) => {
              loads.push(options);
              return { files: { "a.md": "First sample", "z.md": "Last sample",
                "rule.md": "---\ndescription: Unused header\npinned: true\n---\nFull rule.\nSecond line." }, ...(index === undefined ? {} : { index }) };
            },
          },
        },
      });

      for (const prompt of ["one synthetic turn", "a different turn", "another turn"]) {
        const turn = streamHarness({ harness, prompt, session: "same-chat" });
        for await (const _ of turn.textStream) { /* Drain the turn. */ }
        await turn.finished;
        if (systems.length === 2) index = undefined;
      }
      expect(Buffer.from(systems[0]!)).toEqual(Buffer.from(systems[1]!));
      expect(systems[0]).toContain("Always in view (in full):\n- rule.md\nFull rule.\nSecond line.\nFiles (one line each):");
      expect(systems[0]).not.toContain("Unused header");
      expect(systems[0]).toContain("- z.md: Last sample\n- a.md: First sample");
      expect(systems[2]).toContain("- a.md: First sample\n- z.md: Last sample");
      expect(loads).toHaveLength(3);
      for (const load of loads) expect(Object.keys(load).sort()).toEqual(["extraBody", "session", "sessionHostPaths"]);
    });
  });
});
