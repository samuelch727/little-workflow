import { resolveHarnessPath, type HarnessRootDirs } from "../files/path-policy.js";
import type { WorkspaceStorage } from "../files/storage.js";
import type { PersistentDir } from "../types.js";
import { canonicalizePersistentHarnessDir } from "./memory.js";
import { MEMORY_SKILL_NAME } from "./skill.js";
import { isTurnMemoryDir } from "./turn-memory.js";

type Journal = {
  read(): Promise<unknown>;
  write(folders: string[]): Promise<void>;
  clear(): Promise<void>;
  remove(path: string): Promise<void>;
};

/** The host holds the workspace lock through recovery, the turn and disposal. */
export async function journalTurnMemory(
  journal: Journal,
  storage: WorkspaceStorage,
  roots: HarnessRootDirs,
  persistentDirs: readonly PersistentDir<any>[],
): Promise<(() => Promise<void>) | undefined> {
  const old = await journal.read();
  if (old !== undefined) {
    if (!Array.isArray(old) || !old.every((folder): folder is string => typeof folder === "string")) {
      throw new Error("Cannot recover the previous turn's memory checkout.");
    }
    const paths = old.map((folder) => storage.locate(resolveHarnessPath(
      roots, canonicalizePersistentHarnessDir(folder), "delete", { bypassReadOnly: true },
    )));
    await Promise.all([
      ...paths.map((path) => journal.remove(path)),
      journal.remove(storage.path.join(roots.agentsDir, "skills", MEMORY_SKILL_NAME)),
    ]);
    await journal.clear();
  }
  const folders = persistentDirs.filter(isTurnMemoryDir).map(({ harnessDir }) => harnessDir);
  if (folders.length === 0) return undefined;
  // Record only paths, before any memory data can be written to the checkout.
  await journal.write(folders);
  return journal.clear;
}
