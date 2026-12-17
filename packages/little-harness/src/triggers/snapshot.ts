import { stableHash } from "../utils/canonical-hash.js";

export type TriggerSnapshotFile = Readonly<{ path: string; source: string }>;

/** Paths are already resolved to the snapshot root. Source text retains its original line endings. */
export function hashTriggerSnapshot(entry: string, files: readonly TriggerSnapshotFile[]): string {
  const paths = new Set(files.map(({ path }) => path));
  if (!paths.has(entry) || paths.size !== files.length) {
    throw new TypeError("A trigger snapshot requires one entry and unique file paths.");
  }

  const orderedFiles = files.map(({ path, source }) => [path, source] as const);
  orderedFiles.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return stableHash({ format: "lh.trigger.snapshot.v1", entry, files: orderedFiles });
}
