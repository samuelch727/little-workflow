import { tool, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  answerInputRequest, createHarness, generateHarness, harnessToolContext, listInputRequests,
  localHost, resumeParked, safeToolGate, streamHarness, virtualHost, withEffect, type ToolGateCall,
} from "../index.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessHost } from "../types.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

const body = "a".repeat(35_000) + "UNIQUE_MIDDLE" + "b".repeat(35_000);
const x = withEffect(tool({ inputSchema: z.object({}), execute: async () => body }), "read");
const reader = "read_tool_result";
const path = "/session/.tool-results/x/call_1.txt";

function script(steps: [string, unknown][]) {
  const prompts: string[] = [], menus: string[][] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt, tools }) => {
      prompts.push(JSON.stringify(prompt));
      menus.push((tools ?? []).map(t => t.name));
      const step = steps.shift();
      return step ? {
        content: [{ type: "tool-call", toolCallId: `call_${prompts.length}`, toolName: step[0], input: JSON.stringify(step[1]) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
      } : {
        content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
      };
    },
  });
  return { model, menus, prompts };
}

it.each(["call", "hook", "step"])("keeps the reader in the %s filter, behind the eval gate and the tool budget", async filter => {
  const { model, prompts, menus } = script([["x", {}], [reader, { path, find: "unique_middle" }], [reader, { path }]]);
  const gate = safeToolGate();
  const calls: ToolGateCall[] = [];
  const harness = createHarness({
    host: virtualHost(), model, tools: { x, other: x }, runtime: { bash: false },
    turnOptions: () => filter === "hook" ? { activeTools: ["x"] } : {},
    workflowBudgets: { maxToolCallsPerTurn: 2 },
  });
  const result = await generateHarness({
    harness, prompt: "Read it.", toolGate: call => { calls.push(call); return gate(call); },
    ...(filter === "step" ? { prepareStep: () => ({ activeTools: ["x"] }) } : {}),
    ...(filter === "call" ? { activeTools: ["x"] } : {}),
  });
  expect(menus[0]).toEqual(["x", reader]);
  expect(prompts[1]).toContain(path);
  expect(prompts[1]).not.toContain("UNIQUE_MIDDLE");
  expect(prompts[2]).toContain("UNIQUE_MIDDLE");
  expect(calls[1]).toMatchObject({ name: reader, effect: "read", origin: "builtin" });
  expect(result.warnings).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ policy: "maxToolCallsPerTurn" }) }));
});

it("reserves the name, honors disabled spooling and leaves tool-free turns alone", async () => {
  const { model, menus } = script([]);
  const config = { host: virtualHost(), model, runtime: { bash: false } };
  expect(() => createHarness({ ...config, tools: { read_tool_result: x } })).toThrow(/reserved/);
  await generateHarness({ harness: createHarness(config), prompt: "No tools" });
  await generateHarness({ harness: createHarness({ ...config, tools: { x } }), toolResultSpooling: false, prompt: "No spools" });
  await generateHarness({ harness: createHarness({ ...config, tools: { x }, toolResultSpooling: false }), toolResultSpooling: {}, prompt: "Spool" });
  expect(menus).toEqual([[], ["x"], ["x", reader]]);
});

it("reads the long fields of a skill and memory file, without exposing other files", async () => {
  const { model, prompts } = script([
    ["load_skill", { name: "sample" }],
    [reader, { path: "/session/.tool-results/load_skill/call_1.json", find: "skill_middle" }],
    ["read_file", { path: "/persistent/memory/sample.md" }],
    [reader, { path: "/session/.tool-results/read_file/call_3.json", find: "memory_middle" }],
  ]);
  const harness = createHarness({
    host: virtualHost(), model, runtime: { bash: false },
    skills: [{ name: "sample", description: "Example", files: { "SKILL.md": body.replace("UNIQUE", "SKILL") } }],
    memory: { commit: "read-only", backend: { load: () => ({ "sample.md": body.replace("UNIQUE", "MEMORY") }) } },
  });
  await generateHarness({ harness, prompt: "Read both." });
  expect(prompts[1]).not.toContain("SKILL_MIDDLE");
  expect(prompts[2]).toContain("SKILL_MIDDLE");
  expect(prompts[3]).not.toContain("MEMORY_MIDDLE");
  expect(prompts[4]).toContain("MEMORY_MIDDLE");
});

it("keeps a pre-park result readable after a restart with tracing off", async () => withTempDir(async dataDir => {
  const { model, prompts } = script([["x", {}], ["wait", {}], [reader, { path, find: "unique_middle" }]]);
  const wait = tool({ inputSchema: z.object({}), execute: async (_, options) => {
    const answer = await harnessToolContext(options).ask!(
      { question: "Continue?", options: [{ id: "yes", label: "Yes" }] }, { key: "continue", wait: true },
    );
    return answer.status === "parked" ? answer.output : "ok";
  } });
  const open = () => createHarness({
    host: localHost({ dataDir }), model, runtime: { bash: false }, trace: false, tools: { x, wait }, humanInput: { tool: false },
  });
  expect((await generateHarness({ harness: open(), session: "one", prompt: "Read after waiting." })).status).toBe("parked");
  const harness = open();
  const [request] = await listInputRequests({ harness, sessionId: "one" });
  await answerInputRequest({ harness, sessionId: "one", requestId: request!.requestId, answer: { option: "yes" } });
  expect((await resumeParked({ harness })).resumed[0]?.result.status).toBe("completed");
  expect(prompts.at(-1)).toContain("UNIQUE_MIDDLE");
}));

it("does not expose an app's hidden output, even at the correct spool path", async () => {
  const { model, prompts } = script([["x", {}], [reader, { path, find: "unique_middle" }]]);
  const hidden = tool({ inputSchema: z.object({}), execute: async () => body, toModelOutput: () => ({ type: "text", value: "hidden" }) });
  const harness = createHarness({ host: virtualHost(), model, tools: { x: hidden }, runtime: { bash: false } });
  await generateHarness({ harness, prompt: "Check visibility." });
  expect(prompts[2]).toContain("this session");
  expect(prompts[2]).not.toContain("UNIQUE_MIDDLE");
});

it("respects an explicit tool gate even when the reader is active", async () => {
  const { model, prompts } = script([["x", {}], [reader, { path, find: "unique_middle" }]]);
  const harness = createHarness({ host: virtualHost(), model, tools: { x }, runtime: { bash: false } });
  await generateHarness({
    harness, prompt: "Check the gate.",
    toolGate: call => call.name === reader ? { action: "stub", reason: "denied", result: "reader denied" } : { action: "run" },
  });
  expect(prompts[2]).toContain("reader denied");
  expect(prompts[2]).not.toContain("UNIQUE_MIDDLE");
});

// LittleDB's host makes a FileWriter of its own for every turn. Reading must need nothing else from it.
function ownWriterHost(fs: InMemoryFs): HarnessHost {
  const base = virtualHost({ fs });
  return { ...base, async prepareTurn(options) {
    const turn = await base.prepareTurn(options);
    return { ...turn, files: { ...turn.files } };
  } };
}

it("reads on a host with its own file writer, in a later turn, after a restart and after the tool is removed", async () => {
  const fs = new InMemoryFs();
  const options = { runtime: { bash: false }, trace: false } as const;
  const first = script([["x", {}], [reader, { path, find: "unique_middle" }]]);
  await generateHarness({ harness: createHarness({ ...options, host: ownWriterHost(fs), model: first.model, tools: { x } }), session: "one", prompt: "Look." });
  expect(first.prompts[1]).toContain("Use read_tool_result with this path");
  expect(first.prompts.at(-1)).toContain("UNIQUE_MIDDLE");
  const next = script([[reader, { path, find: "unique_middle" }]]);
  await generateHarness({ harness: createHarness({ ...options, host: ownWriterHost(fs), model: next.model, tools: { other: x } }), session: "one", prompt: "Look again." });
  expect(next.prompts.at(-1)).toContain("UNIQUE_MIDDLE");
});

it("keeps the hidden result of a tool closed after a later version drops the tool or its toModelOutput", async () => {
  const fs = new InMemoryFs();
  const hidden = tool({ inputSchema: z.object({}), execute: async () => body, toModelOutput: () => ({ type: "text", value: "hidden" }) });
  const turn = async (tools: ToolSet, steps: [string, unknown][]) => {
    const { model, prompts } = script(steps);
    await generateHarness({ harness: createHarness({ host: ownWriterHost(fs), model, tools, runtime: { bash: false }, trace: false }), session: "one", prompt: "Look." });
    return prompts.at(-1);
  };
  await turn({ x: hidden }, [["x", {}]]);
  const saved = fs.getAllPaths().find(file => file.endsWith("/x/call_1.txt"))!;
  expect(await fs.readFile(saved)).toBe(body);
  for (const tools of [{ other: x }, { x }]) {
    for (const target of [path, saved]) {
      const last = await turn(tools, [[reader, { path: target, find: "unique_middle" }]]);
      expect(last).toContain("this session");
      expect(last).not.toContain("UNIQUE_MIDDLE");
    }
  }
});

it("doesn't name the reader in the message of a tool with its own model output", async () => {
  const { model, prompts } = script([["x", {}]]);
  const hidden = tool({ inputSchema: z.object({}), execute: async () => body,
    toModelOutput: ({ output }) => ({ type: "text", value: (output as unknown as { message: string }).message }) });
  await generateHarness({ harness: createHarness({ host: virtualHost(), model, tools: { x: hidden }, runtime: { bash: false } }), prompt: "Check." });
  expect(prompts.at(-1)).toContain("This result is long");
  expect(prompts.at(-1)).not.toContain(reader);
});

it("reads in a streamed turn", async () => {
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
    prompts.push(JSON.stringify(prompt));
    const step = prompts.length;
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step < 3) {
        controller.enqueue({ type: "tool-call", toolCallId: "call_" + step, toolName: step === 1 ? "x" : reader,
          input: step === 1 ? "{}" : JSON.stringify({ path, find: "unique_middle" }) });
      }
      const reason = step < 3 ? "tool-calls" : "stop";
      controller.enqueue({ type: "finish", finishReason: { unified: reason, raw: reason }, usage });
      controller.close();
    } }) };
  } });
  await streamHarness({ harness: createHarness({ host: virtualHost(), model, tools: { x }, runtime: { bash: false } }), prompt: "Look." }).finished;
  expect(prompts[1]).not.toContain("UNIQUE_MIDDLE");
  expect(prompts[2]).toContain("UNIQUE_MIDDLE");
});
