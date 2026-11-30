import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryFs } from "just-bash";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  answerInputRequest, createHarness, generateHarness, harnessToolContext, listInputRequests,
  localHost, resumeParked, streamHarness, virtualHost, type HarnessEvent,
} from "../index.js";
import { withTempDir } from "../test/temp.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const finishReason = { unified: "stop", raw: "stop" } as const;

function recordingModel() {
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return { content: [{ type: "text", text: "done" }], finishReason, usage, warnings: [] };
    },
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "done" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "finish", finishReason, usage });
            controller.close();
          },
        }),
      };
    },
  });
  return { model, prompts };
}

describe("turn memory", () => {
  it.each(["local", "virtual"] as const)("prepares and disposes each invocation on the %s host", async (kind) => {
    await withTempDir(async (dataDir) => {
      const host = kind === "local" ? localHost<{ attach: boolean }>({ dataDir, sandbox: "in-process" }) :
        virtualHost<{ attach: boolean }>();
      const order: string[] = [];
      const { model, prompts } = recordingModel();
      const store = vi.fn();
      const hook = vi.fn(({ extraBody }: { extraBody?: { attach: boolean } | undefined }) => {
        order.push("resolve");
        return extraBody?.attach ? [{
          harnessDir: "/persistent/dynamic",
          guide: "Synthetic guidance.",
          backend: { load: () => ({ "dynamic.md": "Synthetic turn memory." }), store },
        }] : [];
      });
      const harness = createHarness({
        host: {
          ...host,
          prepareTurn(options) {
            order.push("prepare");
            return host.prepareTurn(options);
          },
        },
        model,
        runtime: { bash: false },
        memory: [
          { harnessDir: "/persistent/fixed", backend: { load: () => ({ "fixed.md": "Fixed note." }) } },
          { forTurn: hook },
        ],
      });
      const first = await generateHarness({ harness, prompt: "Read the notes", session: "chat", extraBody: { attach: true } });
      expect(first.status).toBe("completed");
      expect(hook.mock.calls[0]?.[0]).toMatchObject({ session: { id: "chat" }, turnId: expect.any(String) });
      expect(prompts[0]?.indexOf("fixed.md")).toBeLessThan(prompts[0]!.indexOf("dynamic.md"));
      expect(store).toHaveBeenCalledOnce();
      expect(await first.session.files.list("/persistent")).toEqual([
        expect.objectContaining({ path: "/persistent/fixed" }),
      ]);
      await expect(first.session.files.read("/.agents/skills/memory/SKILL.md")).rejects.toThrow();

      const stream = streamHarness({ harness, prompt: "Read again", session: "chat", extraBody: { attach: false } });
      expect((await stream.finished).status).toBe("completed");
      expect(order).toEqual(["resolve", "prepare", "resolve", "prepare"]);
      expect(prompts[1]).toContain("fixed.md");
      expect(prompts[1]).not.toContain("dynamic.md");
      expect(store).toHaveBeenCalledOnce();
    });
  });

  it.each(["local", "virtual"] as const)("recovers a recorded %s checkout before a new turn", async (kind) => {
    await withTempDir(async (dataDir) => {
      const fs = new InMemoryFs();
      const host = kind === "local" ? localHost({ dataDir, sandbox: "in-process" }) : virtualHost({ fs });
      const session = await host.sessions.getOrCreate({ id: "synthetic" });
      const folder = "/persistent/previous";
      await session.files.write(folder + "/note.md", "Synthetic interrupted checkout.");
      if (kind === "local") {
        const turns = join(session.dataDir!, "turns");
        await mkdir(turns, { recursive: true });
        await writeFile(join(turns, "memory-checkout.json"), JSON.stringify([folder]));
      } else {
        await fs.writeFile("/.little-harness/memory-checkout.json", JSON.stringify([folder]));
      }
      const { model } = recordingModel();
      const harness = createHarness({ host, model, runtime: { bash: false } });
      const result = await generateHarness({ harness, session, prompt: "Start a new turn" });
      expect(result.status).toBe("completed");
      expect(await session.files.list("/persistent")).toEqual([]);
    });
  });

  it("skips overlapping, local and manual turn mounts with one diagnostic per folder", async () => {
    const { model, prompts } = recordingModel();
    const events: HarnessEvent[] = [];
    const good = vi.fn(() => ({ "kept.md": "Synthetic note." }));
    const skipped = vi.fn(() => ({}));
    const harness = createHarness({
      host: virtualHost(), model, runtime: { bash: false },
      persistentDirs: [{ harnessDir: "/persistent/work", load: () => ({}) }],
      memory: { forTurn: () => [
        { harnessDir: "/persistent/work/sub", backend: { load: skipped } },
        { harnessDir: "/persistent/local", sourceDir: "local" },
        { harnessDir: "/persistent/manual", commit: "manual", backend: { load: skipped } },
        { harnessDir: "/persistent/kept", backend: { load: good }, canWrite: () => false },
        { harnessDir: "/persistent/kept", backend: { load: skipped } },
      ] },
    });
    const result = await generateHarness({ harness, prompt: "Proceed", onEvent: (event) => { events.push(event); } });
    expect(result.status).toBe("completed");
    expect(good).toHaveBeenCalledOnce();
    expect(skipped).not.toHaveBeenCalled();
    expect(prompts[0]).toContain("This memory is read-only");
    expect(events.filter(({ type }) => type === "harness.memory.turn.warning").map(({ metadata }) => metadata))
      .toEqual([
        { reason: "overlapping_mount", harnessDir: "/persistent/work/sub" },
        { reason: "unsupported_mount", harnessDir: "/persistent/local" },
        { reason: "unsupported_mount", harnessDir: "/persistent/manual" },
        { reason: "overlapping_mount", harnessDir: "/persistent/kept" },
      ]);
  });

  it("keeps fixed memory when a resolver rejects", async () => {
    const { model, prompts } = recordingModel();
    const events: HarnessEvent[] = [];
    const harness = createHarness({
      host: virtualHost(), model, runtime: { bash: false },
      memory: [
        { backend: { load: () => ({ "fixed.md": "Fixed note." }) } },
        { forTurn: async () => { throw new Error("synthetic resolver detail"); } },
      ],
    });
    expect((await generateHarness({ harness, prompt: "Proceed", onEvent: (event) => { events.push(event); } })).status)
      .toBe("completed");
    expect(prompts[0]).toContain("fixed.md");
    expect(events.filter(({ type }) => type === "harness.memory.turn.warning")).toEqual([
      expect.objectContaining({ metadata: { reason: "resolver_failed" } }),
    ]);
    expect(JSON.stringify(events)).not.toContain("synthetic resolver detail");
  });

  it.each([
    { mode: "timer", context: undefined },
    { mode: "caller", context: { phase: "continuation" } },
    { mode: "resolver failure", context: { phase: "unavailable" } },
  ])("resolves a fresh checkout when an admitted turn continues ($mode)", async ({ context }) => {
    type Context = { phase: string };
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        if (prompt.some(({ role }) => role === "tool")) {
          return { content: [{ type: "text", text: "done" }], finishReason, usage, warnings: [] };
        }
        return {
          content: [{ type: "tool-call", toolCallId: "wait", toolName: "wait", input: "{}" }],
          finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
        };
      },
    });
    const firstLoad = vi.fn(() => ({ "synthetic.md": "A test note." }));
    const secondLoad = vi.fn(() => ({ "synthetic.md": "The note for this invocation." }));
    const resolver = vi.fn(({ extraBody }: {
      session: { id: string }; turnId: string; extraBody?: Context | undefined;
    }) => {
      if (extraBody?.phase === "unavailable") throw new Error("Synthetic failure.");
      const load = extraBody?.phase === "start" ? firstLoad : secondLoad;
      return [{ harnessDir: "/persistent/dynamic", backend: { load } }];
    });
    const fixedLoad = vi.fn(() => ({ "reference.md": "Reference." }));
    const harness = createHarness({
      host: virtualHost<Context>(), model, humanInput: { tool: false }, runtime: { bash: false },
      memory: [{ backend: { load: fixedLoad } }, { forTurn: resolver }],
      tools: {
        wait: tool({
          inputSchema: z.object({}),
          execute: async (_, options) => {
            const result = await harnessToolContext(options).ask!(
              { question: "Proceed?", options: [{ id: "yes", label: "Yes" }] },
              { key: "confirm", wait: true },
            );
            return result.status === "parked" ? result.output : "done";
          },
        }),
      },
    });
    const sessionId = "synthetic";
    const parked = await generateHarness({
      harness, session: sessionId, prompt: "Prepare", extraBody: { phase: "start" },
    });
    expect(parked.status).toBe("parked");
    await expect(parked.session.files.read("/persistent/dynamic/synthetic.md")).rejects.toThrow();
    const [request] = await listInputRequests({ harness, sessionId });
    await answerInputRequest({ harness, sessionId, requestId: request!.requestId, answer: { option: "yes" } });
    const events: HarnessEvent[] = [];
    const resumed = await resumeParked({
      harness, sessionId,
      ...(context === undefined ? {} : { extraBody: context }),
      onEvent: (event) => { events.push(event); },
    });
    expect(resumed.failed).toEqual([]);
    expect(resumed.resumed[0]?.result).toMatchObject({ status: "completed", text: "done" });
    expect(resolver).toHaveBeenCalledTimes(2);
    const [before, after] = resolver.mock.calls.map(([call]) => call);
    expect(before).toMatchObject({ session: { id: sessionId }, extraBody: { phase: "start" } });
    expect(after).toMatchObject({ session: { id: sessionId } });
    expect(after?.extraBody).toEqual(context);
    expect(after?.turnId).not.toBe(before?.turnId);
    expect(firstLoad).toHaveBeenCalledOnce();
    expect(fixedLoad).toHaveBeenCalledTimes(2);
    if (context?.phase === "unavailable") {
      expect(secondLoad).not.toHaveBeenCalled();
      expect(events.filter(({ type }) => type === "harness.memory.turn.warning")).toHaveLength(1);
    } else {
      expect(secondLoad).toHaveBeenCalledOnce();
    }
    await expect(parked.session.files.read("/persistent/dynamic/synthetic.md")).rejects.toThrow();
  });
});
