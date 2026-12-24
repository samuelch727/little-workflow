import type { FilledCodeOutput } from "../reviewer-code-contract.js";
import type {
  ArtifactRef,
  HarnessSession,
  HarnessWarning,
  PersistenceStatus,
  TraceRef,
} from "../types.js";

export type HarnessParkedPending = {
  taskIds?: readonly string[];
  toolCallIds?: readonly string[];
  mode?: "all" | "any";
};

export type HarnessParkedResult = {
  status: "parked";
  continuationId: string;
  pending: HarnessParkedPending;
  session: HarnessSession;
  artifacts: ArtifactRef[];
  trace: TraceRef;
  warnings: HarnessWarning[];
};

export type HarnessCompletedResult<TOutput = string> = {
  status: "completed";
  /** Validated owner-declared output selected by the installed filler. */
  declaredOutput?: FilledCodeOutput;
  /** A soft stop completed while calling tools: harness step cap or caller condition. */
  stopReason?: "step-limit" | "stop-condition" | "progress-check";
  /** The trusted installed tool-call budget that ended the snapshot loop. */
  snapshotToolCallLimit?: number;
  text: string;
  output: TOutput;
  session: HarnessSession;
  artifacts: ArtifactRef[];
  trace: TraceRef;
  persistence: PersistenceStatus;
  commitManual(): Promise<PersistenceStatus>;
  warnings: HarnessWarning[];
};

/** A turn can finish by completing or by parking until its pending work settles. */
export type HarnessTurnResult<TOutput = string> =
  | HarnessCompletedResult<TOutput>
  | HarnessParkedResult;


export type StreamHarnessCompletedResult = {
  status: "completed";
  /** Validated owner-declared output selected by the installed filler. */
  declaredOutput?: FilledCodeOutput;
  /** A soft stop completed while calling tools: harness step cap or caller condition. */
  stopReason?: "step-limit" | "stop-condition" | "progress-check";
  /** The number of model steps completed when the trusted format 1 host stop fired. */
  snapshotSettingsStepLimit?: number;
  /** The trusted installed tool-call budget that ended the snapshot loop. */
  snapshotToolCallLimit?: number;
  session: HarnessSession;
  artifacts: ArtifactRef[];
  trace: TraceRef;
  persistence: PersistenceStatus;
  commitManual(): Promise<PersistenceStatus>;
  warnings: HarnessWarning[];
};

export type StreamHarnessTurnFinished =
  | StreamHarnessCompletedResult
  | HarnessParkedResult;

