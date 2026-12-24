import { HarnessInputError, HarnessTurnNotContinuableError } from "../errors.js";
import type { Harness, HarnessHost, HarnessSession, PersistentDir, PreparedTurn } from "../types.js";
import type { AgentContinuationPin } from "../sub-agents/turn.js";
import { modelFailedEventData } from "./model-events.js";
import type { ShellTaskRecords } from "../runtime/shell-tasks.js";
import type { snapshotState, SnapshotResumeContext } from "./snapshot-turn.js";
import {
  loadSavedTurn,
  savedStartOf,
  turnRecorder,
  type HarnessTurnJournal,
  type HarnessTurnRef,
  type InterruptedModelCall,
  type SavedStart,
  type SavedTurn,
  type TurnRecorder,
} from "./turn-journal.js";

/**
 * Turns that started on this host and never ended, because their process did. Pass each `turnId`
 * as `continueTurn` to `generateHarness` or `streamHarness` to go on with it, or to `discardTurn`
 * to leave it. Call it when your server starts, before new turns run in those sessions.
 *
 * A turn that another process runs right now is listed too; continuing it is refused as `running`.
 */
export async function unfinishedTurns(options: {
  harness: Harness<any, any>;
  /** Only this session's turns. */
  sessionId?: string;
}): Promise<readonly HarnessTurnRef[]> {
  return await options.harness.config.host.durable?.turnJournal?.list(options.sessionId) ?? [];
}

/** Forgets a cut-off turn, so that it can't be continued any more. Refused while the turn runs. */
export async function discardTurn(options: { harness: Harness<any, any>; sessionId: string; turnId: string }): Promise<void> {
  const turn = { sessionId: options.sessionId, turnId: options.turnId };
  const journal = requireJournal(options.harness.config.host, turn);
  const held = await journal.hold(turn);
  try {
    await journal.remove(turn);
  } finally {
    await held.release();
  }
}

/** Runs `run` with what a cut-off turn had saved, and no other run of that turn meanwhile. */
export async function withSavedTurn<T>(
  options: {
    harness: Harness<any, any>; session?: string | HarnessSession; continueTurn?: string;
    prompt?: unknown; type?: unknown; input?: unknown;
  },
  run: (saved: SavedTurn) => Promise<T>,
): Promise<T> {
  const sessionId = typeof options.session === "object" ? options.session.id : options.session;
  if (sessionId === undefined || !options.continueTurn) {
    throw new HarnessInputError("`continueTurn` takes a turn's id and needs that turn's `session`.");
  }
  if (options.prompt !== undefined || options.type !== undefined || options.input !== undefined) {
    throw new HarnessInputError("`continueTurn` goes on with the turn's own messages. Leave out `prompt`, `type` and `input`.");
  }
  const turn = { sessionId, turnId: options.continueTurn };
  const journal = requireJournal(options.harness.config.host, turn);
  const held = await journal.hold(turn);
  try {
    return await run(await loadSavedTurn(journal, turn));
  } finally {
    await held.release();
  }
}

/** What a run goes on from: a parked turn whose wait is over, or a turn that a restart cut off. */
export type TurnResume = { readonly continuationId: string } | { readonly saved: SavedTurn };

/** What the turn's `turnOptions` hook decided before the restart, for the hook to decide it again. */
export function savedTurnDecision({ start, turn }: SavedTurn): SnapshotResumeContext {
  return {
    continuationId: start.continuationId ?? turn.turnId,
    ...(start.pin === undefined ? {} : { pin: start.pin }),
    ...(start.metadata === undefined ? {} : { metadata: start.metadata }),
    ...(start.snapshotReceipts === undefined ? {} : { snapshotReceipts: start.snapshotReceipts }),
  };
}

export function turnContinuedEvent(saved: SavedTurn) {
  const metadata = {
    step: saved.answered + 1,
    continuation: saved.count,
    reusedCalls: saved.calls.reused,
    repeatedCalls: saved.calls.repeated,
    unknownCalls: saved.calls.unknown,
  };
  return { type: "harness.turn.continued" as const, turnId: saved.turn.turnId, payload: metadata, metadata };
}

/** Ends the model call that the restart cut off. The step's next attempt is a call of its own. */
export function interruptedModelEvent(attempt: InterruptedModelCall) {
  const error = new Error("A restart cut this model call off.");
  error.name = "ModelCallInterrupted";
  return {
    type: "harness.model.failed" as const,
    occurrenceId: attempt.occurrenceId,
    stepId: `step_${attempt.step + 1}`,
    ...modelFailedEventData({ callId: attempt.callId, stepNumber: attempt.step + 1, model: attempt.model, durationMs: 0, reasoning: undefined, error }),
  };
}

/** The cut-off turn that was continuing this parked one, if a restart cut it off. */
export async function unfinishedResume(
  host: HarnessHost<any>,
  sessionId: string,
  continuationId: string,
): Promise<HarnessTurnRef | undefined> {
  const journal = host.durable?.turnJournal;
  for (const turn of await journal?.list(sessionId) ?? []) {
    if ((await savedStartOf(journal!, turn))?.continuationId === continuationId) return turn;
  }
  return undefined;
}

function requireJournal(host: HarnessHost<any>, turn: HarnessTurnRef): HarnessTurnJournal {
  const journal = host.durable?.turnJournal;
  if (journal === undefined) {
    throw new HarnessTurnNotContinuableError("unsupported", "This host doesn't save running turns, so it can't continue one.", { ...turn });
  }
  return journal;
}

/** One run's hold on its turn's journal, from before its first model step to the end of the turn. */
export function turnRecording(host: HarnessHost<any>, turn: HarnessTurnRef, saved: SavedTurn | undefined) {
  const journal = host.durable?.turnJournal;
  let held: { release(): Promise<void> } | undefined;
  let recorder: TurnRecorder | undefined;
  /** Keeps the turn's background commands. A turn that isn't recorded keeps none. */
  const shellTasks: ShellTaskRecords = {
    saved: saved?.shellTasks,
    started: async taskId => recorder?.shellTaskStarted(taskId),
    ended: async view => recorder?.shellTaskEnded(view),
  };

  return {
    /** Starts to record, unless the host or the turn can't be continued later. */
    async begin(input: {
      readonly prepared: Pick<PreparedTurn<any>, "persistentDirChanges">;
      readonly persistentDirs: readonly PersistentDir<any>[];
      readonly snapshot: ReturnType<typeof snapshotState>;
      readonly start: Omit<SavedStart, "snapshotReceipts">;
      readonly pinOf: (toolCallId: string) => AgentContinuationPin | undefined;
      readonly onFailure: (error: unknown) => void;
    }): Promise<TurnRecorder | undefined> {
      const { prepared, snapshot } = input;
      const capabilities = snapshot?.capabilities;
      let receipts: SavedStart["snapshotReceipts"];
      let canContinue = journal !== undefined && snapshot?.codeHooks === undefined &&
        (prepared.persistentDirChanges !== undefined || input.persistentDirs.every(dir => dir.commit === "read-only"));
      try {
        receipts = capabilities?.receipts();
      } catch {
        // This version's authority can't be proven to a later run.
        canContinue = false;
      }
      if (!canContinue || journal === undefined) {
        if (saved === undefined) return undefined;
        throw new HarnessTurnNotContinuableError("unsupported", "The turn's host or version changed, so the turn can't go on.", { ...turn });
      }
      if (saved?.stuck) {
        throw new HarnessTurnNotContinuableError("no_progress",
          `The turn was cut off again and again at step ${saved.answered + 1}, so it stopped.`, { ...turn, step: saved.answered + 1 });
      }
      if (saved === undefined) held = await journal.hold(turn);
      recorder = turnRecorder({
        journal, turn, saved, onFailure: input.onFailure, pinOf: input.pinOf,
        unsavedFolders: async () => capabilities ? capabilities.unsavedMemory() : prepared.persistentDirChanges?.(),
      });
      await recorder.start({ ...input.start, ...(receipts === undefined ? {} : { snapshotReceipts: receipts }) });
      return recorder;
    },
    shellTasks,
    /** The turn ended, in whatever way, so nothing of it is left to continue. */
    async end(): Promise<void> {
      recorder?.close();
      // Neither may change how the turn ended. A journal that stays behind only plays back to the same end.
      if (recorder !== undefined || saved !== undefined) {
        await journal!.remove(turn).catch(() => journal!.remove(turn)).catch(() => undefined);
      }
      await held?.release().catch(() => undefined);
    },
  };
}
