import { describe, expect, it } from "vitest";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { atJournalWrite, cutAndContinue, cutAtEveryEvent, expectWhole, HIDDEN, modes, promptsWithoutCut, type Setup, type TurnOptions } from "../test/cut-turns.js";
import { withTempDir } from "../test/temp.js";

/** Messages that arrive while the turn runs, once each, as an app's own store has them. */
const arriving: TurnOptions = () => {
  const queue = [{ messageId: "m1", text: "Also mind the gap." }];
  return { inbox: { take: async step => step?.stepNumber === 1 ? queue : [] } };
};

describe.each(modes)("a turn that a restart cut off, with %s", (mode) => {
  it.each<{ name: string; setup?: () => () => Setup; turn?: TurnOptions; compressed?: true }>([
    { name: "plain" },
    { name: "context policy", compressed: true, setup: () => () => ({ contextPolicy: { compressAt: 60, keepRecentTokens: 0, summaries: false } }) },
    { name: "own prepareStep and messages that arrive", turn: () => ({
      ...arriving(),
      prepareStep: ({ stepNumber, messages }) => stepNumber === 0 ? undefined
        : { messages: [...messages, { role: "user" as const, content: `Step ${stepNumber}.` }], instructions: `Rules of step ${stepNumber}.` },
    }) },
    { name: "session log", setup: () => { const sessionLog = inMemorySessionLog(); return () => ({ sessionLog }); } },
    { name: "session log and hidden trace", setup: () => { const sessionLog = inMemorySessionLog(); return () => ({ sessionLog, trace: HIDDEN }); } },
  ])("goes on after a cut at each of its events ($name)", async ({ setup, turn = () => ({}), compressed }) => {
    const prompts = await promptsWithoutCut(mode, setup?.()(), turn);
    const points = await cutAtEveryEvent({ mode, ...(setup ? { setup } : {}), turn }, outcome => expectWhole(outcome, { prompts, compressed }));
    expect(points.length).toBeGreaterThan(12);
  });

  it("goes on after a cut before and after each write of its progress", async () => {
    const names = new Set<string>();
    let ended = false;
    for (let at = 1; !ended; at += 1) {
      for (const side of ["before", "after"] as const) {
        await withTempDir(async dir => {
          const outcome = await cutAndContinue({
            mode, dir,
            cut: process => ({ wrapHost: host => atJournalWrite(host, async (written, name, when) => {
              await process.alive();
              if (written === at && when === side) {
                names.add(`${side} ${name.split("-", 1)[0]}`);
                await process.cut();
              }
            }) }),
          });
          ended = outcome.ended;
          if (outcome.continued) await expectWhole(outcome).catch(error => { throw new Error(`cut ${side} write ${at}: ${error}`, { cause: error }); });
          else if (!ended) expect([at, side]).toEqual([1, "before"]);
        });
      }
    }
    expect([...names].sort()).toEqual(["before", "after"].flatMap(side =>
      ["answer", "call", "result", "start", "step"].map(name => `${side} ${name}`)).sort());
  });

  it("asks the model again for an answer it was cut off in", async () => {
    for (const step of [0, 1, 2]) {
      await withTempDir(async dir => {
        const outcome = await cutAndContinue({
          mode, dir, cut: process => ({ beforeEnd: async at => { if (at === step) await process.cut(); } }),
        });
        await expectWhole(outcome);
        expect(outcome.world.asked.map(asked => asked.step)).toEqual([...Array(step + 1).keys(), ...[0, 1, 2].slice(step)]);
        const failed = outcome.world.events.filter(event => event.type === "harness.model.failed");
        expect(failed).toHaveLength(1);
        expect(failed[0]).toMatchObject({ stepId: `step_${step + 1}`, metadata: { error: { name: "ModelCallInterrupted" } } });
      });
    }
  });

  it.each([
    { id: "a", name: "look", runs: 2, reply: '"look a ok"', counts: { reusedCalls: 2, repeatedCalls: 0, unknownCalls: 0 } },
    { id: "b", name: "send", runs: 1, reply: "may or may not have taken effect", counts: { reusedCalls: 2, repeatedCalls: 0, unknownCalls: 1 } },
    { id: "c", name: "note", runs: 1, reply: "may or may not have taken effect", counts: { reusedCalls: 2, repeatedCalls: 0, unknownCalls: 1 } },
  ])("keeps the finished calls when it is cut off inside $name", async ({ id, name, runs, reply, counts }) => {
    await withTempDir(async dir => {
      const outcome = await cutAndContinue({
        mode, dir,
        cut: process => ({ during: async current => {
          if (current !== id) return;
          await new Promise(resolve => setTimeout(resolve, 60));
          await process.cut();
        } }),
      });
      await expectWhole(outcome);
      expect(outcome.continued!.text).toContain(reply.startsWith('"') ? JSON.stringify(reply) : reply);
      expect(outcome.world.ran.filter(entry => entry === `${name}:${id}`)).toHaveLength(runs);
      expect(outcome.world.events.find(event => event.type === "harness.turn.continued")?.metadata).toEqual({ step: 2, continuation: 1, ...counts });
    });
  });
});
