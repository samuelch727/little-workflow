import type { ToolSet } from "ai";
import { HarnessInputError } from "../errors.js";
import type { SnapshotCapabilityContext } from "../snapshot-capabilities.js";
import type { HarnessEventInput, HarnessMemoryOptions } from "../types.js";
import { virtualHost } from "../virtual-host/virtual-host.js";
import type { UnsavedFolderChanges } from "../execution/turn-journal.js";
import { createMemoryFileTools } from "./file-tools.js";
import { buildMemorySystemContext, resolveMemoryLayer } from "./memory.js";

export type SnapshotAttachedMemoryInstallation = Readonly<{
  /** Resolve the authenticated turn's mounted memory using the host's ordinary policy. */
  load(context: SnapshotCapabilityContext, turnId: string): Promise<{
    /**
     * Opaque identity of the current grant. Bind the principal, roles and effective access,
     * environment, and selected layer copies. A resume must obtain this grant again through
     * a fresh load. File contents, revisions and the newly issued lease do not define the grant.
     */
    receipt: string;
    memory: readonly HarnessMemoryOptions[];
  }>;
  /** Verify that the view still belongs to the active turn and principal.
   * A supplied scope is unique to an SDK-dispatched memory tool call and aborts when it closes.
   * A host can reuse a successful check within that scope, but must still check local authority.
   */
  isCurrent(context: SnapshotCapabilityContext, turnId: string, receipt: string, toolScope?: AbortSignal): boolean | Promise<boolean>;
}>;

export const ATTACHED_MEMORY_MODE = "turn-attached-memory-v1";
export const attachedMemoryToolDefinitions = () => createMemoryFileTools([], false, false, "this turn's attached memory folders");

type Emit = (event: HarnessEventInput) => Promise<unknown>;

export async function mountSnapshotAttachedMemory(
  context: SnapshotCapabilityContext,
  turnId: string,
  options: readonly HarnessMemoryOptions[],
  emit: Emit,
  beforeStore: () => Promise<void>,
  changes?: UnsavedFolderChanges,
) {
  const dirs = options.map(option => {
    if (!option.backend || option.sourceDir !== undefined || option.commit === "manual")
      throw new HarnessInputError("Snapshot attached memory requires a turn-scoped backend.");
    return resolveMemoryLayer({ ...option, skill: false });
  });
  const memory = dirs.map(({ config }) => config);
  if (memory.some(({ harnessDir }, index) => memory.slice(0, index).some(other =>
    other.harnessDir === harnessDir || other.harnessDir.startsWith(harnessDir + "/") ||
    harnessDir.startsWith(other.harnessDir + "/"))))
    throw new HarnessInputError("Snapshot attached memory folders overlap.");

  // The ordinary persistence lifecycle runs in a separate filesystem. A native tool's
  // session, the durable workspace, and every code route have no access to this checkout.
  const host = virtualHost();
  const session = await host.sessions.getOrCreate({ id: context.sessionId });
  const persistentDirs = dirs.map(({ persistentDir }) => {
    const store = persistentDir.store;
    if (store === undefined) return persistentDir;
    return { ...persistentDir, store: async (options: Parameters<typeof store>[0]) => {
      // Keep the authority check adjacent to each backend write. The ordinary commit
      // lifecycle reports a refusal as a failed save after the model has answered.
      await beforeStore();
      await store(options);
    } };
  });
  const prepared = await host.prepareTurn({ session, turnId, extraBody: context.extraBody,
    persistentDirs,
  });
  const emitEvent = async (event: HarnessEventInput) => { await emit(event); };
  await prepared.loadPersistentDirs({ emit: emitEvent, changes });
  const tools = createMemoryFileTools(memory);

  return {
    render: () => buildMemorySystemContext(memory, prepared.files, {
      readOnlyDirs: session.getReadOnlyPersistentDirs(), hasMemorySkill: false,
      indexFor: dir => prepared.persistentDirIndex?.(dir),
    }),
    execute(name: string, input: unknown, call: Parameters<NonNullable<ToolSet[string]["execute"]>>[1]) {
      if (!memory.length) throw new HarnessInputError("This turn has no attached memory.");
      const executionContext = {
        toolCallId: call.toolCallId, context: undefined, messages: [],
        ...(call.abortSignal === undefined ? {} : { abortSignal: call.abortSignal }),
        files: prepared.files, session,
      };
      const run = () => tools[name]!.execute!(input, executionContext);
      return (name === "write_file" || name === "delete_file") && prepared.checkMemoryTool
        ? prepared.checkMemoryTool(run)
        : run();
    },
    changes: () => prepared.persistentDirChanges!(),
    commit: () => prepared.commitPersistentDirs({ emit: emitEvent }),
  };
}
