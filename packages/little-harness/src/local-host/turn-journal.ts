import { join } from "node:path";
import { HarnessTurnNotContinuableError } from "../errors.js";
import type { HarnessTurnJournal, HarnessTurnRef } from "../execution/turn-journal.js";
import { DurableLockTimeoutError, recordKey, type DurableJsonStore } from "./durable-store.js";

/** The entry every journal begins with. It is removed first, so a journal without it is a removed one. */
const FIRST_ENTRY = "start";

export function createTurnJournal(store: DurableJsonStore, rootDir: string): HarnessTurnJournal {
  const root = join(rootDir, "turn-journals");
  const sessionDir = (sessionId: string) => join(root, recordKey(sessionId));
  const turnDir = (turn: HarnessTurnRef) => join(sessionDir(turn.sessionId), recordKey(turn.turnId));
  const held = new Set<string>();
  // Every entry has to survive the process: a call that ran and left no trace would run twice.
  const write = (path: string, value: unknown) => (store.writeJsonDurable ?? store.writeJson).call(store, path, value);

  async function removeDir(dir: string): Promise<void> {
    await store.remove(join(dir, `${FIRST_ENTRY}.json`));
    for (const name of await store.listDir(dir)) await store.remove(join(dir, name));
    await store.remove(dir);
  }

  return {
    async hold(turn) {
      const key = turnDir(turn);
      const running = () => new HarnessTurnNotContinuableError("running", "The turn is still running.", { ...turn });
      if (held.has(key)) throw running();
      held.add(key);
      let release!: () => void;
      let acquire!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const acquired = new Promise<void>(resolve => { acquire = resolve; });
      const holding = store.withLock({ kind: "turn-journal", ...turn }, async () => {
        acquire();
        await released;
      }).finally(() => held.delete(key));
      try {
        // `holding` settles first only when the lock was never taken.
        await Promise.race([acquired, holding]);
      } catch (error) {
        throw error instanceof DurableLockTimeoutError ? running() : error;
      }
      return {
        async release() {
          release();
          await holding;
        },
      };
    },
    async write(turn, entry, value) {
      await write(join(turnDir(turn), `${entry}.json`), value);
    },
    async read(turn) {
      const dir = turnDir(turn);
      const names = (await store.listDir(dir)).filter(name => name.endsWith(".json"));
      const entries = await Promise.all(names.map(async name =>
        [name.slice(0, -".json".length), await store.readJson<unknown>(join(dir, name))] as const));
      return new Map(entries.filter(([, value]) => value !== undefined));
    },
    async remove(turn) {
      await removeDir(turnDir(turn));
    },
    async list(sessionId) {
      const dirs = sessionId === undefined
        ? (await store.listDir(root)).map(name => join(root, name))
        : [sessionDir(sessionId)];
      const turns: HarnessTurnRef[] = [];
      for (const dir of dirs) {
        for (const name of await store.listDir(dir)) {
          const path = join(dir, name);
          if (held.has(path)) continue;
          const start = await store.readJson<Partial<HarnessTurnRef>>(join(path, `${FIRST_ENTRY}.json`));
          if (typeof start?.sessionId === "string" && typeof start.turnId === "string") {
            turns.push({ sessionId: start.sessionId, turnId: start.turnId });
          } else {
            // A crash stopped this journal's removal half way.
            await removeDir(path);
          }
        }
      }
      return turns;
    },
  };
}
