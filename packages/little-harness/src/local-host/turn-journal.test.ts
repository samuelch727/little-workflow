import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTempDir } from "../test/temp.js";
import { createLocalHarnessDurableServices } from "./durable-services.js";
import { recordKey } from "./durable-store.js";

const turn = { sessionId: "session-1", turnId: "turn_1" };
const lockPath = (rootDir: string) => join(rootDir, ".locks", `${recordKey({ kind: "turn-journal", ...turn })}.lock`);
/** What another process sharing the directory has. */
const journalOf = (rootDir: string) => createLocalHarnessDurableServices({ rootDir }).turnJournal!;

/** Leaves another process's lock, which differs from what this process would write in `change`. */
async function leaveLock(rootDir: string, change: Record<string, unknown>) {
  const held = await journalOf(rootDir).hold(turn);
  const path = join(lockPath(rootDir), "owner.json");
  const owner = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await held.release();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ ...owner, ...change }));
  return path;
}

/** Lets the time a process waits for a lock pass quickly. */
function hurry() {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now += 200);
}

afterEach(() => { vi.restoreAllMocks(); });

describe("the hold on a turn", () => {
  it("is refused to a second run, in this process and in another", async () => {
    await withTempDir(async rootDir => {
      const journal = journalOf(rootDir);
      const held = await journal.hold(turn);
      await expect(journal.hold(turn)).rejects.toMatchObject({ name: "HarnessTurnNotContinuableError", reason: "running" });
      hurry();
      await expect(journalOf(rootDir).hold(turn)).rejects.toMatchObject({ reason: "running" });
      vi.restoreAllMocks();
      await held.release();
      await (await journalOf(rootDir).hold(turn)).release();
    });
  });

  // A container starts its process again under the same pid.
  it.runIf(process.platform === "linux")("goes at once to a process that restarted with the dead one's pid", async () => {
    await withTempDir(async rootDir => {
      await leaveLock(rootDir, { processStart: "1" });
      const startedAt = Date.now();
      await (await journalOf(rootDir).hold(turn)).release();
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    });
  });

  it("stays with another machine until that one stops renewing it", async () => {
    await withTempDir(async rootDir => {
      const owner = await leaveLock(rootDir, { host: `${hostname()}-other`, pid: 2 ** 30 });
      hurry();
      await expect(journalOf(rootDir).hold(turn)).rejects.toMatchObject({ reason: "running" });
      vi.restoreAllMocks();
      const old = new Date(Date.now() - 60_000);
      await utimes(owner, old, old);
      await (await journalOf(rootDir).hold(turn)).release();
    });
  });
});

it("gives a dead process's lock to one of many that want it", async () => {
  await withTempDir(async rootDir => {
    const path = join(rootDir, ".locks", `${recordKey(["task-ledger", "session-1"])}.lock`);
    await mkdir(path, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);
    const tasks = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      createLocalHarnessDurableServices({ rootDir }).tasks.reserveTask({ sessionId: "session-1", kind: "tool", purpose: `task ${index}` })));
    // Two that held it together would have given out the same number.
    expect(new Set(tasks.map(task => task.taskId)).size).toBe(12);
  });
});

it("lists the turns that have a journal, and clears up one whose removal was cut off", async () => {
  await withTempDir(async rootDir => {
    const journal = journalOf(rootDir);
    const other = { sessionId: "session-2", turnId: "turn_2" };
    await journal.write(turn, "start", { ...turn, version: 1 });
    await journal.write(turn, "answer-0", { text: "hi" });
    await journal.write(other, "answer-0", {});
    expect(await journal.list()).toEqual([turn]);
    expect(await journal.list("session-2")).toEqual([]);
    expect((await journal.read(other)).size).toBe(0);
    const held = await journal.hold(turn);
    expect(await journal.list()).toEqual([]);
    expect(await journalOf(rootDir).list("session-1")).toEqual([turn]);
    await held.release();
    await journal.remove(turn);
    await journal.remove(turn);
    expect(await journalOf(rootDir).list()).toEqual([]);
  });
});
