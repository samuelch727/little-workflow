import type { HarnessSnapshotRegistry, SnapshotContext } from "../execution-snapshot.js";
import type { LegacyHarnessCodeBlock } from "../reviewer-code-contract.js";

/** Fixture for the rebuild of an already admitted format-2 version. */
export function legacyCodeToolSnapshot(
  registry: HarnessSnapshotRegistry,
  context: SnapshotContext,
  request: Record<string, unknown> & { code: LegacyHarnessCodeBlock<Record<string, never>> },
) {
  const { code, ...legacy } = request;
  const base = registry.admit({ ...legacy, harnessFormat: 1 }).content;
  return registry.codeSnapshot({ ...base, harnessFormat: 2, code }, context);
}
