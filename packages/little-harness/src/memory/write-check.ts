import { HarnessInputError } from "../errors.js";
import { diffSnapshots, type FolderSnapshot } from "../files/diff.js";
import type { HarnessSession, PersistentDir } from "../types.js";
import { memoryHasDocumentLine, memoryPinnedBody } from "./memory.js";

type MemoryMount<TExtraBody> = {
  dir: PersistentDir<TExtraBody>;
  before: FolderSnapshot;
  cursor?: unknown;
  writable: boolean;
};

/** Ask the store about pins and documents while the file tool can still return a refusal. */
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
        const written = [...Object.values(changed.created), ...Object.values(changed.updated)];
        const checkDocument = written.some(memoryHasDocumentLine);
        if (!checkDocument && !written.some(content => memoryPinnedBody(content) !== undefined)) continue;
        let message: string | undefined;
        try {
          message = await dir.checkPins!({
            extraBody: options.extraBody,
            session,
            ...(dir.includeTurnId && options.turnId !== undefined ? { turnId: options.turnId } : {}),
            harnessDir: dir.harnessDir,
            changes: diffSnapshots(item.before, snapshot),
            snapshot,
            cursor: item.cursor,
            sessionHostPaths: options.hostPaths,
            ...(checkDocument ? { checkDocument: true } : {}),
          });
        } catch (error) {
          if (!checkDocument) throw error;
          // Hosts may refuse a check before the request, for example after a copy changes.
          message = "The document could not be verified. Try saving again shortly.";
        }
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
