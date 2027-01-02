import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { inProgram } from "../lib/programs.ts";

test("a program waits for a minute for the next run, and then it leaves", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The programs don't hold up the one that started them, so something else has to.
  const up = setInterval(() => {}, 1000);
  t.after(() => clearInterval(up));
  const idle = (globalThis as unknown as { idlePrograms: { program: import("node:child_process").ChildProcess }[] }).idlePrograms;
  const run = (timeZone: string | null = null) => inProgram({ input: {}, last: undefined, scheduled: false, code: "export default () => ({ at: 1 })" } as never, { timeZone, seconds: 30 });
  await run();
  const [{ program }] = idle as [typeof idle[number]];
  t.mock.timers.tick(50_000);
  await run();
  assert.equal(idle[0]!.program, program, "the same one runs it");
  t.mock.timers.tick(50_000);
  assert(program.connected, "the minute begins again");
  // No more than three wait.
  for (const zone of ["Asia/Taipei", "Europe/Berlin", "UTC"]) await run(zone);
  assert.equal(idle.length, 3);
  const last = idle.map(each => each.program), over = last.map(each => each.exitCode ?? once(each, "exit"));
  t.mock.timers.tick(60_000);
  assert.equal(idle.length, 0);
  await Promise.all(over);
});

test("a program that can't be started is an error of its run, and the app goes on", async t => {
  const { cwd } = process;
  t.after(() => { process.cwd = cwd; process.execPath = node; });
  const node = process.execPath;
  process.execPath = "/no/such/node";
  await assert.rejects(inProgram({ input: {}, last: undefined, scheduled: false, code: "export default () => ({ at: 1 })" } as never, { timeZone: "Asia/Tokyo", seconds: 30 }), /could not be started|stopped before/u);
});

test("only so many work at once, and the next one waits for a place", async () => {
  const places = (globalThis as unknown as { programPlaces: { taken: number; waiting: (() => void)[] } }).programPlaces, { taken } = places;
  places.taken = Infinity;
  const run = inProgram({ input: {}, last: undefined, scheduled: false, code: "export default () => ({ at: 1 })" } as never, { timeZone: null, seconds: 30 });
  assert.equal(await Promise.race([run.then(() => "It ran."), new Promise(resolve => setTimeout(resolve, 200, "It waits."))]), "It waits.");
  places.taken = taken;
  places.waiting.shift()!();
  assert.deepEqual((await run).answer, { at: 1 });
});
