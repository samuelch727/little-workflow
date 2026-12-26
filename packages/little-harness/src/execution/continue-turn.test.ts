import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { HarnessInputError, HarnessTurnNotContinuableError } from "../errors.js";
import { createHarnessSnapshotRegistry, type SnapshotDigest } from "../execution-snapshot.js";
import { digest } from "../harness-contract-v1/harness.js";
import { answerInputRequest, listInputRequests } from "../human-input/answers.js";
import { localDir, localHost } from "../local-host/index.js";
import { asTool, harnessToolContext, safeToolGate, withEffect, withMock } from "../index.js";
import { defineAgent } from "../sub-agents/definitions.js";
import {
  atJournalWrite, createAgent, createProcess, createTools, createWorld, cutAndContinue, cutAtEveryEvent, expectWhole, filesWith,
  HIDDEN, call, modes, outcomes, PROMPT, report, restart, run, script, scriptedModel, SECRET, SESSION, type AgentInput, type Script,
} from "../test/cut-turns.js";
import { withTempDir } from "../test/temp.js";
import { repeatable } from "../tool-effects.js";
import type { HarnessResumeQueueRecord } from "../tasks/ledger.js";
import type { HarnessEvent, HarnessHost } from "../types.js";
import { discardTurn, unfinishedTurns } from "./continue-turn.js";
import { generateHarness } from "./generate-harness.js";
import { resumeParked } from "./resume-parked.js";
import { streamHarness } from "./stream-harness.js";

const hash = `sha256:${"a".repeat(64)}` as SnapshotDigest;

/** An installed version of the scripted agent. */
async function installedAgent(input: AgentInput, authorize?: () => string | false) {
  const tools = createTools(input.world, input.process, input.during);
  const model = scriptedModel(input.world, input.process, input.script, input.beforeEnd);
  const names = Object.keys(tools);
  const registry = await createHarnessSnapshotRegistry({
    runtime: hash, turnLimits: { maxSteps: 6 },
    ...(authorize ? { capabilities: { installation: hash, authorize } } : { assertCurrent: () => undefined }),
    tools: Object.fromEntries(names.map(name => [name, { tool: tools[name]!, implementationHash: hash, effect: name === "look" ? "read" : "write" }])),
    envelope: { allowedTools: names, requiredTools: [], defaultTools: names, ownerRules: "" },
  });
  const harness = createHarness({
    host: localHost({ dataDir: input.dir, sandbox: "in-process" }), model, tools, executionRegistry: registry,
    runtime: { bash: false }, turnLimits: { maxSteps: 6 },
  });
  const { content } = registry.admit({ harnessFormat: 1, system: "Installed.", files: {}, tools: Object.fromEntries(names.map(name => [name, { description: name }])) });
  return { harness, first: { executionSnapshot: await registry.snapshot(content, { model, toolState: digest(null), memorySnapshot: digest(null), ...registry.capabilityPins }) } };
}

describe.each(modes)("continuing a turn, with %s", (mode) => {
  it("goes on with an installed version, from the version the turn saved", async () => {
    const points = await cutAtEveryEvent({ mode, build: installedAgent }, async outcome => {
      await expectWhole(outcome);
      expect(outcome.world.events.filter(event => event.type === "harness.snapshot.catalog_presented")).toHaveLength(1);
    });
    expect(points.length).toBeGreaterThan(12);
  });

  it("asks again before it shows an answer that was saved before the restart", async () => {
    await withTempDir(async dir => {
      let processes = 0, asked = 0;
      await expect(cutAndContinue({
        mode, dir, script: [() => [{ type: "text", text: "The saved answer." }]],
        build: input => {
          const restarted = ++processes === 2;
          // The turn may start again. Access ends right after that.
          return installedAgent(input, () => restarted && ++asked > 1 ? false : "scope");
        },
        cut: process => ({ onEvent: async event => { if (event.type === "harness.model.responded") await process.cut(); } }),
      })).rejects.toThrow(/authoriz/i);
      expect(asked).toBe(2);
    });
  });

  it("keeps edits in persistent folders that the turn had not saved yet", async () => {
    await withTempDir(dir => withTempDir(async source => {
      const outcome = await cutAndContinue({
        mode, dir,
        script: [
          () => [call("save", "one")],
          () => [call("save", "two")],
          () => [call("save", "three")],
          report,
        ],
        build: async input => {
          const save = tool({
            description: "save", inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }, options) => {
              await input.process.alive();
              const { files } = harnessToolContext(options);
              await files.writeText(`/persistent/notes/${id}.md`, id);
              await files.writeText("/persistent/notes/log.md", `${await files.read("/persistent/notes/log.md").then(file => file.text(), () => "")}${id};`);
              return `saved ${id}`;
            },
          });
          return { harness: createHarness({
            host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
            model: scriptedModel(input.world, input.process, input.script, input.beforeEnd), tools: { save },
            persistentDirs: [localDir({ sourceDir: source, harnessDir: "/persistent/notes", commit: "after-turn" })],
          }) };
        },
        cut: process => ({ beforeEnd: async step => { if (step === 2) await process.cut(); } }),
      });
      expect(outcome.continued).toMatchObject({ status: "completed" });
      expect((await readdir(source)).sort()).toEqual(["log.md", "one.md", "three.md", "two.md"]);
      expect(await readFile(join(source, "log.md"), "utf8")).toBe("one;two;three;");
    }));
  });

  it("reuses a completed mock result after a cut without repeating the mock or executing the tool", async () => {
    await withTempDir(async dir => {
      let mocked = 0, executed = 0;
      const outcome = await cutAndContinue({
        mode, dir, script: [() => [call("save", "one")], report],
        build: async input => {
          const save = tool({
            inputSchema: z.object({ id: z.string() }),
            execute: async () => { executed++; return "unexpected"; },
          });
          return { harness: createHarness({
            host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
            model: scriptedModel(input.world, input.process, input.script, input.beforeEnd),
            turnOptions: () => ({ toolGate: safeToolGate() }),
            tools: { save: withMock(repeatable(withEffect(save, "write")), ({ id }) => {
              mocked++;
              return `mocked-${id}`;
            }) },
          }) };
        },
        cut: process => ({ beforeEnd: async step => { if (step === 1) await process.cut(); } }),
      });
      expect(outcome.continued!.text).toContain("mocked-one");
      expect(mocked).toBe(1);
      expect(executed).toBe(0);
    });
  });

  it("runs a repeatable call again with the same id", async () => {
    await withTempDir(async dir => {
      const ids: unknown[] = [];
      const outcome = await cutAndContinue({
        mode, dir, script: [() => [call("pay", "x")], report],
        build: async input => ({ harness: createHarness({
          host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
          model: scriptedModel(input.world, input.process, input.script),
          tools: { pay: repeatable(tool({
            description: "pay", inputSchema: z.object({ id: z.string() }),
            execute: async (_input, options) => {
              ids.push((options as { invocationId?: string }).invocationId);
              if (ids.length === 1) await input.process.cut();
              return "paid";
            },
          })) },
        }) }),
        cut: () => ({}),
      });
      expect(outcome.continued!.text).toContain("paid");
      expect(ids).toEqual([expect.any(String), ids[0]]);
      expect(outcome.world.events.find(event => event.type === "harness.turn.continued")?.metadata)
        .toEqual({ step: 2, continuation: 1, reusedCalls: 0, repeatedCalls: 1, unknownCalls: 0 });
    });
  });

  describe("with a command in the background", () => {
    const wait: Script[number] = prompt => {
      const started = outcomes(prompt)["call-x"];
      const taskIds = started === undefined ? [] : [(JSON.parse(started) as { taskId: string }).taskId];
      return [{ type: "tool-call", toolCallId: "call-w", toolName: "await_tasks", input: JSON.stringify({ taskIds, mode: "all" }) }];
    };
    const go = (dir: string, seconds: number, cut: Parameters<typeof cutAndContinue>[0]["cut"]) => cutAndContinue({
      mode, dir, cut,
      script: [
        () => [{ type: "tool-call", toolCallId: "call-x", toolName: "bash", input: JSON.stringify({ command: `echo begin; sleep ${seconds}; echo end` }) }],
        wait, report,
      ],
      build: async input => {
        const host = localHost({ dataDir: input.dir, sandbox: "in-process" });
        const inTurn = Object.assign(Object.create(host) as HarnessHost, {
          prepareTurn: async (...args: Parameters<HarnessHost["prepareTurn"]>) =>
            Object.assign(await host.prepareTurn(...args), { taskControlMode: "in-turn" as const }),
        });
        return { harness: createHarness({
          host: input.wrapHost?.(inTurn) ?? inTurn, model: scriptedModel(input.world, input.process, input.script, input.beforeEnd),
          runtime: { codeRuns: { checkInMs: 20 } },
        }) };
      },
    });

    it("still has the output of one that finished before the restart", async () => {
      await withTempDir(async dir => {
        const outcome = await go(dir, 0.1, process => ({ wrapHost: host => atJournalWrite(host, async (_written, name, when) => {
          await process.alive();
          if (name.startsWith("output-") && when === "after") await process.cut();
        }) }));
        const waited = JSON.parse(JSON.parse(outcome.continued!.text)["call-w"] as string) as unknown;
        expect(waited).toEqual({ status: "satisfied", tasks: [
          { taskId: expect.any(String), status: "completed", output: { stdout: "begin\nend\n", stderr: "", exitCode: 0 } },
        ] });
      });
    });

    it("says so when the restart cut it off", async () => {
      await withTempDir(async dir => {
        const outcome = await go(dir, 1, process => ({ beforeEnd: async step => { if (step === 1) await process.cut(); } }));
        const waited = JSON.parse(JSON.parse(outcome.continued!.text)["call-w"] as string) as unknown;
        expect(waited).toEqual({ status: "satisfied", tasks: [
          { taskId: expect.any(String), status: "failed", error: expect.stringContaining("may have done part of its work") },
        ] });
      });
    });
  });

  it("tells the model when a sub-agent was cut off, and doesn't start it again", async () => {
    await withTempDir(async dir => {
      const helper = defineAgent("helper", { instructions: "Help.", model: "fast" });
      let children = 0;
      const outcome = await cutAndContinue({
        mode, dir,
        script: [() => [{ type: "tool-call", toolCallId: "call-h", toolName: "helper", input: JSON.stringify({ prompt: "Help me." }) }], report],
        build: async input => ({ harness: createHarness({
          host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
          model: scriptedModel(input.world, input.process, input.script),
          subAgents: [helper], tools: { helper: asTool(helper) },
          models: { fast: new MockLanguageModelV3({ modelId: "fast", doGenerate: async () => {
            children += 1;
            await input.process.cut();
            throw new Error("unreachable");
          } }) },
        }) }),
        cut: () => ({}),
      });
      expect(outcome.continued).toMatchObject({ status: "completed", text: expect.stringContaining("may or may not have taken effect") });
      expect(children).toBe(1);
    });
  });

  it("goes on with the sub-agents a repeatable call had finished", async () => {
    await withTempDir(async dir => {
      const asked: string[] = [];
      let cut = false;
      const reply = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      const outcome = await cutAndContinue({
        mode, dir, script: [() => [call("pipeline", "p")], report],
        build: async input => ({ harness: createHarness({
          host: localHost({ dataDir: input.dir, sandbox: "in-process" }),
          model: scriptedModel(input.world, input.process, input.script),
          models: { fast: new MockLanguageModelV3({ modelId: "fast", doGenerate: async ({ prompt }) => {
            const text = JSON.stringify(prompt).includes("first") ? "first" : "second";
            asked.push(text);
            return reply(`${text} done`);
          } }) },
          tools: { pipeline: repeatable(tool({
            description: "pipeline", inputSchema: z.object({ id: z.string() }),
            execute: async (_input, options) => {
              const agents = harnessToolContext(options).agents!;
              const first = await agents.generate({ model: "fast", prompt: "first" });
              if (!cut) { cut = true; await input.process.cut(); }
              const second = await agents.generate({ model: "fast", prompt: "second" });
              return [first, second].map(result => result.status === "ok" ? result.output : result.status).join(", ");
            },
          })) },
        }) }),
        cut: () => ({}),
      });
      expect(asked).toEqual(["first", "second"]);
      expect(outcome.continued!.text).toContain("first done, second done");
    });
  });

  it("keeps the conversation out of events, files of the trace and errors", async () => {
    await withTempDir(async dir => {
      const outcome = await cutAndContinue({
        mode, dir, setup: () => () => ({ trace: HIDDEN }),
        cut: process => ({ during: async id => { if (id === "d") await process.cut(); } }),
      });
      await expectWhole(outcome);
      expect(JSON.stringify(outcome.world.events)).not.toContain(SECRET);
      for (const name of await readdir(outcome.dir!, { recursive: true })) {
        if (!name.endsWith(".jsonl") && !name.endsWith(".ndjson")) continue;
        expect(await readFile(join(outcome.dir!, name), "utf8"), name).not.toContain(SECRET);
      }
    });
  });

  it("stops when its progress can't be saved, without a word of it in the error", async () => {
    await withTempDir(async dir => {
      const events: HarnessEvent[] = [];
      const world = createWorld();
      const harness = createAgent({
        dir, world, process: createProcess(), script, setup: { trace: HIDDEN },
        wrapHost: host => atJournalWrite(host, async (_written, name, when) => {
          if (name.startsWith("call-") && when === "before") throw new Error(`disk full while writing ${SECRET}`);
        }),
      });
      const error = await run(mode, { harness, session: SESSION, prompt: PROMPT, onEvent: event => { events.push(event); } }).catch((caught: unknown) => caught as Error);
      expect(error).toMatchObject({ name: "HarnessPersistenceError" });
      expect(`${(error as Error).message}${JSON.stringify(error)}${JSON.stringify(events)}`).not.toContain(SECRET);
      expect(world.ran.filter(entry => !entry.startsWith("look"))).toEqual([]);
      expect(await unfinishedTurns({ harness })).toEqual([]);
    });
  });

  it("lets one run at a time go on with a turn", async () => {
    await withTempDir(async dir => {
      const world = createWorld();
      const first = createProcess();
      void run(mode, { harness: createAgent({ dir, world, process: first, script, during: async () => first.cut() }), session: SESSION, prompt: PROMPT });
      await first.death;
      const next = await restart(dir);
      const start = () => createAgent({ dir: next, world, process: createProcess(), script });
      const harness = start();
      const [turn] = await unfinishedTurns({ harness });
      const options = { session: SESSION, continueTurn: turn!.turnId };
      const results = await Promise.allSettled([run(mode, { harness, ...options }), run(mode, { harness, ...options })]);
      expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { name: "HarnessTurnNotContinuableError", reason: "running" } });
      await expect(run(mode, { harness: start(), ...options })).rejects.toMatchObject({ reason: "not_found" });
    });
  });

  it("fails after three restarts at the same step, and names it", async () => {
    await withTempDir(async start => {
      const world = createWorld();
      let dir = start;
      let continueTurn: string | undefined;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const process = createProcess();
        const harness = createAgent({ dir, world, process, script, beforeEnd: async step => { if (step === 1) await process.cut(); } });
        void run(mode, { harness, session: SESSION, ...(continueTurn === undefined ? { prompt: PROMPT } : { continueTurn }) });
        await process.death;
        dir = await restart(dir);
        continueTurn = (await unfinishedTurns({ harness: createAgent({ dir, world, process: createProcess(), script }) }))[0]!.turnId;
      }
      const events: HarnessEvent[] = [];
      const harness = createAgent({ dir, world, process: createProcess(), script });
      await expect(run(mode, { harness, session: SESSION, continueTurn: continueTurn!, onEvent: event => { events.push(event); } }))
        .rejects.toMatchObject({ name: "HarnessTurnNotContinuableError", reason: "no_progress", message: expect.stringContaining("step 2") });
      expect(events.map(event => event.type)).toEqual(expect.arrayContaining(["harness.turn.continued", "harness.session.failed"]));
      expect(await unfinishedTurns({ harness })).toEqual([]);
      expect(world.asked.filter(({ step }) => step === 1)).toHaveLength(4);
    });
  });

  it("goes on with the steps the turn had left", async () => {
    for (const [maxSteps, stopReason] of [[4, undefined], [3, "step-limit"]] as const) {
      await withTempDir(async dir => {
        const outcome = await cutAndContinue({
          mode, dir, setup: () => () => ({ turnLimits: { accounting: "logical-turn", maxSteps } }),
          cut: process => ({ beforeEnd: async step => { if (step === 1) await process.cut(); } }),
        });
        expect(outcome.continued!.status).toBe("completed");
        // The attempt that was cut off counts: nobody knows what it cost.
        expect(outcome.world.asked.map(({ step }) => step)).toEqual(stopReason === undefined ? [0, 1, 1, 2] : [0, 1, 1]);
      });
    }
  });

  it("leaves nothing to continue when the turn ends, in whatever way", async () => {
    await withTempDir(async dir => {
      const world = createWorld();
      const aborter = new AbortController();
      const ends: [string, () => void, string][] = [
        ["completed", () => undefined, "completed"],
        ["failed", () => { throw new Error("no answer"); }, "no answer"],
        ["aborted", () => { aborter.abort(new Error("stopped")); aborter.signal.throwIfAborted(); }, "stopped"],
      ];
      for (const [name, atStepTwo, end] of ends) {
        const harness = createAgent({ dir, world, process: createProcess(), script, beforeEnd: async step => { if (step === 1) atStepTwo(); } });
        const outcome = await run(mode, { harness, session: name, prompt: PROMPT, maxRetries: 0, abortSignal: aborter.signal }).then(result => result.status, (error: Error) => error.message);
        expect(outcome).toContain(end);
        expect(await unfinishedTurns({ harness })).toEqual([]);
      }
      expect(await filesWith(dir, "turn-journals")).toEqual([]);
    });
  });
});

describe("continueTurn", () => {
  it("streams on under the same message id", async () => {
    await withTempDir(async dir => {
      const world = createWorld();
      const first = createProcess();
      const ids: (string | undefined)[] = [];
      const start = async (options: Parameters<typeof streamHarness>[0], until: Promise<unknown>) => {
        const reader = streamHarness(options).toUIMessageStream().getReader();
        const text: string[] = [];
        const read = (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            const chunk = value as { type: string; messageId?: string; delta?: string };
            if (chunk.type === "start") ids.push(chunk.messageId);
            if (chunk.type === "text-delta") text.push(chunk.delta!);
          }
        })();
        await Promise.race([until, read]);
        return text.join("");
      };
      await start({ harness: createAgent({ dir, world, process: first, script, during: async id => { if (id === "d") await first.cut(); } }), session: SESSION, prompt: PROMPT }, first.death);
      const harness = createAgent({ dir: await restart(dir), world, process: createProcess(), script });
      const text = await start({ harness, session: SESSION, continueTurn: (await unfinishedTurns({ harness }))[0]!.turnId }, new Promise(() => undefined));
      expect(ids).toEqual([expect.stringMatching(/^msg_/), ids[0]]);
      // The finished step is in the stream again, so a client that starts over has the whole reply.
      expect(text).toMatch(/^Looking\..*may or may not/su);
    });
  });

  it("goes on with a parked turn's continuation, also when resumeParked meets it", async () => {
    for (const through of ["continueTurn", "resumeParked", "streamHarness"] as const) {
      await withTempDir(async dir => {
        const world = createWorld();
        const runs: string[] = [];
        const steps: Script = [() => [call("change", "x"), call("look", "a")], () => [call("send", "b")], report];
        const start = (at: string, process: ReturnType<typeof createProcess>, during?: (id: string) => Promise<void>) => createHarness({
          host: localHost({ dataDir: at, sandbox: "in-process" }),
          model: scriptedModel(world, process, steps), humanInput: { tool: false },
          tools: { ...createTools(world, process, during), change: tool({
            description: "change", inputSchema: z.object({ id: z.string() }),
            execute: async (_input, options) => {
              runs.push("change");
              const asked = await harnessToolContext(options).ask!({ question: "Change it?", options: [{ id: "yes", label: "Yes" }] }, { key: "change", wait: true });
              return asked.status === "parked" ? asked.output : `changed: ${asked.answer?.option}`;
            },
          }) },
        });
        const parking = start(dir, createProcess());
        expect(await generateHarness({ harness: parking, session: SESSION, prompt: PROMPT })).toMatchObject({ status: "parked" });
        expect(await unfinishedTurns({ harness: parking })).toEqual([]);
        const [question] = await listInputRequests({ harness: parking, sessionId: SESSION });
        await answerInputRequest({ harness: parking, sessionId: SESSION, requestId: question!.requestId, answer: { option: "yes" } });

        const cut = createProcess();
        let claimed: HarnessResumeQueueRecord | undefined;
        void resumeParked({
          harness: start(dir, cut, async id => { if (id === "b") await cut.cut(); }),
          onClaim: (_turn, queued) => { claimed = queued; },
        });
        await cut.death;
        const harness = start(await restart(dir), createProcess());
        const [turn] = await unfinishedTurns({ harness });
        const options = { harness, session: SESSION, continueTurn: turn!.turnId };
        const text = through === "continueTurn" ? await generateHarness(options).then(result => result.status === "completed" ? result.text : "")
          : through === "streamHarness" ? await streamHarness(options).text
          : await resumeAgain(harness, claimed!).then(result => result?.status === "completed" ? result.text : "");
        expect(text).toContain("changed: yes");
        expect(text).toContain("may or may not have taken effect");
        expect(runs).toHaveLength(2);
        expect(world.ran).toEqual(["look:a", "send:b"]);
        expect(await unfinishedTurns({ harness })).toEqual([]);
        expect(await resumeParked({ harness })).toEqual({ resumed: [], failed: [] });
      });
    }

    /** The dead process had claimed the queued turn. A host that sees that puts it back on the queue. */
    async function resumeAgain(harness: ReturnType<typeof createHarness>, { claimedAt: _claimedAt, ...queued }: HarnessResumeQueueRecord) {
      await harness.config.host.durable!.resumeQueue.enqueue(queued);
      const { resumed, failed } = await resumeParked({ harness });
      expect(failed).toEqual([]);
      return resumed[0]?.result;
    }
  });

  it("refuses what it can't go on with", async () => {
    await withTempDir(async dir => {
      const harness = createAgent({ dir, world: createWorld(), process: createProcess(), script });
      await expect(generateHarness({ harness, session: SESSION, continueTurn: "turn_unknown" })).rejects.toMatchObject({ reason: "not_found" });
      await expect(generateHarness({ harness, continueTurn: "turn_unknown" })).rejects.toThrow(HarnessInputError);
      await expect(generateHarness({ harness, session: SESSION, continueTurn: "turn_unknown", prompt: "Again" })).rejects.toThrow(/Leave out/);
      const { durable: _durable, ...rest } = harness.config.host;
      const plain = createHarness({ host: Object.assign(Object.create(harness.config.host), rest, { durable: undefined }), model: scriptedModel(createWorld(), createProcess(), script) });
      expect(await unfinishedTurns({ harness: plain })).toEqual([]);
      await expect(generateHarness({ harness: plain, session: SESSION, continueTurn: "turn_unknown" })).rejects.toBeInstanceOf(HarnessTurnNotContinuableError);
    });
  });

  it("forgets a turn that the host drops", async () => {
    await withTempDir(async dir => {
      const world = createWorld();
      const first = createProcess();
      void generateHarness({ harness: createAgent({ dir, world, process: first, script, during: async () => first.cut() }), session: SESSION, prompt: PROMPT });
      await first.death;
      const next = await restart(dir);
      const harness = createAgent({ dir: next, world, process: createProcess(), script });
      const [turn] = await unfinishedTurns({ harness, sessionId: SESSION });
      expect(await unfinishedTurns({ harness, sessionId: "another" })).toEqual([]);
      await discardTurn({ harness, ...turn! });
      expect(await unfinishedTurns({ harness })).toEqual([]);
      expect(await filesWith(next, "turn-journals")).toEqual([]);
      await expect(generateHarness({ harness, session: SESSION, continueTurn: turn!.turnId })).rejects.toMatchObject({ reason: "not_found" });
    });
  });
});
