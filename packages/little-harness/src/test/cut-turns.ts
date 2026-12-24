import { cp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tool, type LanguageModel, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, expect } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { localHost } from "../local-host/index.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { withTempDir } from "./temp.js";
import { repeatable, withEffect } from "../tool-effects.js";
import type { CreateHarnessOptions, Harness, HarnessEvent, HarnessHost } from "../types.js";
import { unfinishedTurns } from "../execution/continue-turn.js";
import { generateHarness, type GenerateHarnessOptions } from "../execution/generate-harness.js";
import { streamHarness } from "../execution/stream-harness.js";

export type Mode = "generate" | "stream";
export const modes: readonly Mode[] = ["generate", "stream"];
export const SESSION = "session-1";
export const SECRET = "the-word-only-the-conversation-has";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Part = { type: "text"; text: string } | { type: "tool-call"; toolCallId: string; toolName: string; input: string };
type Prompt = Parameters<InstanceType<typeof MockLanguageModelV3>["doGenerate"]>[0]["prompt"];
/** What the agent does, one entry per step. */
export type Script = readonly ((prompt: Prompt) => readonly Part[])[];

export const call = (toolName: string, id: string): Part => ({ type: "tool-call", toolCallId: `call-${id}`, toolName, input: JSON.stringify({ id }) });

/** Every tool result the model can read, by its call. */
export function outcomes(prompt: Prompt): Record<string, string> {
  return Object.fromEntries(prompt.flatMap(message => message.role !== "tool" ? [] : message.content.flatMap(part =>
    part.type === "tool-result" ? [[part.toolCallId, JSON.stringify("value" in part.output ? part.output.value : part.output)]] : [])));
}
export const report = (prompt: Prompt): readonly Part[] => [{ type: "text", text: JSON.stringify(outcomes(prompt)) }];

/** What exists outside the process, and so survives its restart. */
export function createWorld() {
  return { ran: [] as string[], asked: [] as { step: number; prompt: string }[], events: [] as HarnessEvent[] };
}
export type World = ReturnType<typeof createWorld>;

/** One process. After `cut` nothing it does gets any further, and only its files are left. */
export function createProcess() {
  let dead = false;
  let died!: () => void;
  const death = new Promise<void>(resolve => { died = resolve; });
  const alive = async () => { if (dead) await new Promise<never>(() => undefined); };
  return {
    death,
    alive,
    async cut(): Promise<void> {
      dead = true;
      died();
      await alive();
    },
  };
}
export type Process = ReturnType<typeof createProcess>;

export function scriptedModel(world: World, process: Process, script: Script, beforeEnd?: (step: number) => Promise<void>): LanguageModel {
  const ids = script.map(parts => parts([]).flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []));
  const answer = async (prompt: Prompt) => {
    await process.alive();
    const read = JSON.stringify(prompt);
    let step = ids.length;
    while (step > 0 && !ids[step - 1]!.some(id => read.includes(id))) step -= 1;
    world.asked.push({ step, prompt: JSON.stringify(prompt) });
    const content = [...script[step]!(prompt)];
    const calls = content.some(part => part.type === "tool-call");
    return { step, content, finishReason: { unified: calls ? "tool-calls" as const : "stop" as const, raw: undefined } };
  };
  return new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      const { step, ...result } = await answer(prompt);
      await beforeEnd?.(step);
      return { ...result, usage, warnings: [] };
    },
    doStream: async ({ prompt }) => {
      const { step, content, finishReason } = await answer(prompt);
      return {
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const [index, part] of content.entries()) {
              if (part.type === "tool-call") controller.enqueue(part);
              else {
                const id = `text-${index}`;
                controller.enqueue({ type: "text-start", id });
                for (const delta of [part.text.slice(0, 4), part.text.slice(4)]) controller.enqueue({ type: "text-delta", id, delta });
                controller.enqueue({ type: "text-end", id });
              }
            }
            await beforeEnd?.(step);
            controller.enqueue({ type: "finish", finishReason, usage });
            controller.close();
          },
        }),
      };
    },
  });
}

export function createTools(world: World, process: Process, during?: (id: string) => Promise<void>): ToolSet {
  const act = (name: string) => tool({
    description: `${name} something`,
    inputSchema: z.object({ id: z.string() }),
    execute: async ({ id }: { id: string }) => {
      await process.alive();
      world.ran.push(`${name}:${id}`);
      await during?.(id);
      await process.alive();
      return `${name} ${id} ok`;
    },
  });
  return { look: withEffect(act("look"), "read"), send: withEffect(act("send"), "write"), note: act("note"), pay: repeatable(act("pay")) };
}

export type Setup = Partial<Pick<CreateHarnessOptions, "trace" | "persistentDirs" | "contextPolicy" | "turnLimits" | "tools">> & { sessionLog?: ReturnType<typeof inMemorySessionLog> };

export type AgentInput = {
  dir: string; world: World; process: Process; script: Script; setup?: Setup;
  during?: (id: string) => Promise<void>;
  beforeEnd?: (step: number) => Promise<void>;
  wrapHost?: (host: HarnessHost) => HarnessHost;
};

export function createAgent(input: AgentInput): Harness<any, any> {
  const host = localHost({ dataDir: input.dir, sandbox: "in-process" });
  return createHarness({
    host: input.wrapHost?.(host) ?? host,
    model: scriptedModel(input.world, input.process, input.script, input.beforeEnd),
    tools: createTools(input.world, input.process, input.during),
    ...input.setup,
  });
}

export async function run(mode: Mode, options: GenerateHarnessOptions<any, any, any>): Promise<{ text: string; status: string }> {
  if (mode === "generate") {
    const result = await generateHarness(options);
    return { status: result.status, text: result.status === "completed" ? result.text : "" };
  }
  const streaming = streamHarness(options);
  // The turn has ended only once both have settled.
  const [text, finished] = await Promise.allSettled([streaming.text, streaming.finished]);
  if (finished.status === "rejected") throw finished.reason;
  if (text.status === "rejected") throw text.reason;
  return { status: finished.value.status, text: text.value };
}

const restarted: string[] = [];
afterEach(async () => {
  await Promise.all(restarted.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

/** The disk as a restart finds it, without the locks the dead process had. */
export async function restart(dir: string): Promise<string> {
  const next = `${dir}-restarted-${Math.random().toString(36).slice(2)}`;
  restarted.push(next);
  for (let tries = 1; ; tries += 1) {
    // Give what was already on its way the time to reach the disk or the gate.
    await new Promise(resolve => setTimeout(resolve, 15));
    try {
      await cp(dir, next, { recursive: true });
      break;
    } catch (error) {
      // A file that was still being put in place moved while it was copied.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || tries === 20) throw error;
      await rm(next, { recursive: true, force: true });
    }
  }
  for (const entry of await readdir(next, { recursive: true })) {
    if (entry.endsWith(".locks")) await rm(join(next, entry), { recursive: true, force: true });
  }
  return next;
}

/** What the model gets to read at each step of a turn that nothing cuts off. */
export async function promptsWithoutCut(mode: Mode, setup: Setup | undefined, turn: TurnOptions): Promise<readonly string[]> {
  return withTempDir(async dir => {
    const world = createWorld();
    const harness = createAgent({ dir, world, process: createProcess(), script, ...(setup ? { setup } : {}) });
    await run(mode, { harness, session: SESSION, prompt: PROMPT, ...turn() });
    return world.asked.map(({ prompt }) => prompt);
  });
}

export const HIDDEN = { content: { captureModelMessages: false, captureToolInputs: false, captureToolOutputs: false } };
export type TurnOptions = () => Partial<Pick<GenerateHarnessOptions, "inbox" | "prepareStep">>;
export const PROMPT = `Do it. ${SECRET}`;
export const script: Script = [
  () => [{ type: "text", text: "Looking." }, call("look", "a"), call("send", "b"), call("note", "c")],
  () => [call("send", "d")],
  report,
];

/** Runs a turn, cuts it off, and goes on with it in a new process. Undefined when nothing was left to continue. */
export async function cutAndContinue(input: {
  mode: Mode;
  dir: string;
  /** Called once per turn. What it returns is called for each process with its data directory. */
  setup?: () => (dir: string) => Setup;
  script?: Script;
  turn?: TurnOptions;
  /** Another way to create the agent. `first` is what only the turn's first run gets. */
  build?: (input: AgentInput) => Promise<{ harness: Harness<any, any>; first?: Partial<GenerateHarnessOptions> }>;
  cut: (process: Process) => Partial<AgentInput> & { onEvent?: (event: HarnessEvent) => Promise<void> };
}) {
  const world = createWorld();
  const setup = input.setup?.();
  const first = createProcess();
  const { onEvent, ...hooks } = input.cut(first);
  const base = { world, script: input.script ?? script };
  const log = setup?.(input.dir).sessionLog;
  const build = input.build ?? (async agent => ({ harness: createAgent(agent), first: {} }));
  const started = await build({ ...base, dir: input.dir, process: first, ...hooks, ...(setup ? { setup: setup(input.dir) } : {}) });
  const abandoned = run(input.mode, {
    harness: started.harness, session: SESSION, prompt: PROMPT, ...input.turn?.(), ...started.first,
    onEvent: async event => {
      await first.alive();
      world.events.push(event);
      await onEvent?.(event);
      await first.alive();
    },
  });
  const ended = await Promise.race([first.death.then(() => false), abandoned.then(() => true)]);
  if (ended) return { world, ended };

  const dir = await restart(input.dir);
  const second = createProcess();
  const { harness } = await build({ ...base, dir, process: second, ...(setup ? { setup: setup(dir) } : {}) });
  const turns = await unfinishedTurns({ harness });
  if (turns.length === 0) return { world, ended, dir, harness };
  const answered = [...await harness.config.host.durable!.turnJournal!.read(turns[0]!)].filter(([name]) => name.startsWith("answer-")).length;
  const askedBefore = [...world.asked];
  const continued = await run(input.mode, {
    harness, session: SESSION, continueTurn: turns[0]!.turnId, ...input.turn?.(),
    onEvent: async event => { world.events.push(event); },
  });
  // A session log has what the dead process wrote too, also right before it got to its event handler.
  if (log) world.events = log.events as unknown as HarnessEvent[];
  return { world, ended, dir, harness, turn: turns[0]!, answered, askedBefore, continued };
}

export type Continued = Awaited<ReturnType<typeof cutAndContinue>>;

/** What has to be true wherever the turn was cut off. */
export async function expectWhole({ world, turn, answered, askedBefore, continued, harness, dir }: Continued,
  { prompts, compressed }: { prompts?: readonly string[]; compressed?: true | undefined } = {}) {
  const results = JSON.parse(continued!.text.slice(continued!.text.lastIndexOf("{"))) as Record<string, string>;
  expect(continued!.status).toBe("completed");
  expect(Object.keys(results).sort()).toEqual(compressed ? ["call-d"] : ["call-a", "call-b", "call-c", "call-d"]);
  if (!compressed) expect(results["call-a"]).toBe('"look a ok"');
  for (const [name, id] of [["send", "b"], ["note", "c"], ["send", "d"]] as const) {
    if (!(`call-${id}` in results)) continue;
    const runs = world.ran.filter(entry => entry === `${name}:${id}`).length;
    if (results[`call-${id}`] === `"${name} ${id} ok"`) expect(runs).toBe(1);
    else {
      expect(results[`call-${id}`]).toContain("may or may not have taken effect");
      expect(runs).toBeLessThanOrEqual(1);
    }
  }
  // Nobody asks the model again for an answer that was saved.
  const askedAgain = world.asked.slice(askedBefore!.length);
  expect(askedAgain.filter(({ step }) => step < answered!)).toEqual([]);
  // What it is asked reads as if there had been no restart.
  const unknownCalls = world.events.find(event => event.type === "harness.turn.continued")?.metadata?.unknownCalls;
  if (prompts && unknownCalls === 0) {
    for (const { step, prompt } of askedAgain) expect(prompt).toBe(prompts[step]);
  }

  const events = world.events;
  const turnIds = new Set(events.flatMap(event => event.turnId ?? []));
  expect([...turnIds]).toEqual(turnIds.size === 0 ? [] : [turn!.turnId]);
  expect(new Set(events.map(event => (event as { runId?: string }).runId)).size).toBe(1);
  expect(events.filter(event => event.type === "harness.session.started")).toHaveLength(1);
  expect(events.map(event => event.type)).toEqual(expect.arrayContaining(["harness.turn.continued", "harness.session.completed"]));
  for (const [start, ends] of [
    ["harness.model.called", ["harness.model.responded", "harness.model.failed"]],
    ["harness.tool_call.started", ["harness.tool_call.succeeded", "harness.tool_call.failed"]],
  ] as const) {
    const started = new Set(events.filter(event => event.type === start).map(event => event.occurrenceId));
    for (const occurrenceId of started) {
      const kinds = new Set(events.filter(event => event.occurrenceId === occurrenceId && (ends as readonly string[]).includes(event.type)).map(event => event.type));
      expect([...kinds], `${start} ${occurrenceId}`).toHaveLength(1);
    }
    const ended = events.filter(event => (ends as readonly string[]).includes(event.type)).map(event => event.occurrenceId);
    expect(ended.filter(occurrenceId => !started.has(occurrenceId) && start === "harness.tool_call.started")).toEqual([]);
  }
  expect(await unfinishedTurns({ harness: harness! })).toEqual([]);
  expect((await harness!.sessions.get(SESSION))!.id).toBe(SESSION);
  expect(await filesWith(dir!, "turn-journals")).toEqual([]);
}

export async function filesWith(dir: string, part: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).filter(name => name.includes(`${part}/`) && name.endsWith(".json"));
}

/** Cuts the turn at each of its events in turn, and goes on with it every time. */
export async function cutAtEveryEvent(input: Omit<Parameters<typeof cutAndContinue>[0], "dir" | "cut">, check: (outcome: Continued) => Promise<void>) {
  const points: number[] = [];
  let last = false;
  // A few at a time: the disk is most of the time each one takes.
  for (let from = 1; !last; from += 4) {
    await Promise.all([0, 1, 2, 3].map(async offset => {
      const at = from + offset;
      await withTempDir(async dir => {
        const outcome = await cutAndContinue({
          ...input, dir,
          cut: process => {
            let seen = 0;
            return { onEvent: async () => { if (++seen === at) await process.cut(); } };
          },
        });
        if (outcome.ended) last = true;
        else if (outcome.continued === undefined) expect(outcome.world.asked, `cut at event ${at}`).toEqual([]);
        else {
          points.push(at);
          await check(outcome).catch(error => { throw new Error(`cut at event ${at}: ${error}`, { cause: error }); });
        }
      });
    }));
  }
  return points;
}

export function atJournalWrite(host: HarnessHost, gate: (written: number, name: string, when: "before" | "after") => Promise<void>): HarnessHost {
  const journal = host.durable!.turnJournal!;
  let written = 0;
  return Object.assign(Object.create(host) as HarnessHost, { durable: { ...host.durable!, turnJournal: {
    ...journal,
    async write(...args: Parameters<typeof journal.write>) {
      const count = ++written;
      await gate(count, args[1], "before");
      await journal.write(...args);
      await gate(count, args[1], "after");
    },
  } } });
}
