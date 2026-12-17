import { HarnessInputError } from "../errors.js";
import { diffSnapshots, type FolderSnapshot } from "../files/diff.js";
import type { HarnessSession, PersistentDir } from "../types.js";
import { memoryPinnedBody } from "./memory.js";

type MemoryMount<TExtraBody> = {
  dir: PersistentDir<TExtraBody>;
  before: FolderSnapshot;
  cursor?: unknown;
  writable: boolean;
};

/** Reuse the store's capacity refusal while the calling file tool can still return it to the model. */
export function createMemoryWriteCheck<TExtraBody, Mount extends MemoryMount<TExtraBody>>(options: {
  loaded: readonly Mount[];
  snapshot: (mount: Mount) => Promise<FolderSnapshot>;
  session: HarnessSession;
  turnId?: string;
  extraBody?: TExtraBody | undefined;
  hostPaths?: unknown;
}) {
  const { session } = options;
  let checkedTool: Promise<unknown> = Promise.resolve();
  return async (run: () => PromiseLike<unknown> | unknown) => {
    const checked = options.loaded.filter(item => item.writable && item.dir.checkPins);
    if (checked.length === 0) return await run();
    // Model tool calls can run in parallel. Take and restore each tool's own diff.
    const next = checkedTool.then(async () => {
      const beforeTool = await Promise.all(checked.map(item => options.snapshot(item)));
      const result = await run();
      let refusal: string | undefined;
      for (const [i, item] of checked.entries()) {
        const { dir } = item;
        const before = beforeTool[i]!;
        const snapshot = await options.snapshot(item);
        const changed = diffSnapshots(before, snapshot);
        const hasPin = Object.values({ ...changed.created, ...changed.updated })
          .some(content => memoryPinnedBody(content) !== undefined);
        if (!hasPin) continue;
        const message = await dir.checkPins!({
          extraBody: options.extraBody,
          session,
          ...(dir.includeTurnId && options.turnId !== undefined ? { turnId: options.turnId } : {}),
          harnessDir: dir.harnessDir,
          changes: diffSnapshots(item.before, snapshot),
          snapshot,
          cursor: item.cursor,
          sessionHostPaths: options.hostPaths,
        });
        if (!message) continue;
        for (const file of Object.keys(changed.created)) {
          await session.files.remove(`${dir.harnessDir}/${file}`);
        }
        for (const file of [...Object.keys(changed.updated), ...changed.deleted]) {
          await session.files.write(`${dir.harnessDir}/${file}`, before[file]!);
        }
        refusal ??= message;
      }
      if (refusal) throw new HarnessInputError(refusal);
      return result;
    });
    checkedTool = next.catch(() => undefined);
    return await next;
  };
}
