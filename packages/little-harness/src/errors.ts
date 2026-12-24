/**
 * Base class of every error Little Harness throws on purpose, so one `instanceof` check catches
 * them all. `code` is a stable snake_case identifier; subclasses narrow it.
 */
export class LittleHarnessError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LittleHarnessError";
  }
}

export class HarnessPathError extends LittleHarnessError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "harness_path_error", details);
    this.name = "HarnessPathError";
  }
}

export class HarnessConcurrencyError extends LittleHarnessError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "harness_concurrency_error", details);
    this.name = "HarnessConcurrencyError";
  }
}

/**
 * Why a cut-off turn does not go on: `not_found` (it ended, or its host kept nothing about it),
 * `running` (another run has it), `no_progress` (it was cut off again and again at the same step),
 * or `unsupported` (this host, or this release, can't continue it).
 */
export type HarnessTurnNotContinuableReason = "not_found" | "running" | "no_progress" | "unsupported";

export class HarnessTurnNotContinuableError extends LittleHarnessError {
  constructor(
    readonly reason: HarnessTurnNotContinuableReason,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message, "harness_turn_not_continuable", details);
    this.name = "HarnessTurnNotContinuableError";
  }
}

export class HarnessPersistenceError extends LittleHarnessError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "harness_persistence_error", details);
    this.name = "HarnessPersistenceError";
  }
}

/**
 * A failure in the small set of terminal bookkeeping operations that happen
 * after a model has produced its final response.  Keeping this stage marker
 * on the Harness side lets a trusted adapter expose a bounded diagnostic code
 * without replaying the model turn or leaking the underlying error.
 */
export type HarnessTerminalStage =
  | "model_responded"
  | "persistence"
  | "session_completed"
  | "session_status"
  | "artifact_list"
  | "mcp_close";

export class HarnessTerminalStageError extends LittleHarnessError {
  readonly stage: HarnessTerminalStage;

  constructor(stage: HarnessTerminalStage, options?: ErrorOptions) {
    super(`Little Harness terminal ${stage} stage failed.`,
      `harness_terminal_${stage}_failed`, undefined, options);
    this.name = "HarnessTerminalStageError";
    this.stage = stage;
  }
}

export class HarnessInputError extends LittleHarnessError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, "harness_input_error", details);
    this.name = "HarnessInputError";
  }
}

export class SnapshotSkillLookupError extends HarnessInputError {
  static readonly errorName = "SnapshotSkillLookupError";
  static readonly genericMessage = "Unknown snapshot skill.";

  constructor(names: readonly string[]) {
    super(names.length
      ? `${SnapshotSkillLookupError.genericMessage} Available skills are ${names.join(", ")}.`
      : "This agent has no skills, so load_skill can't open anything. Answer without it.");
    this.name = SnapshotSkillLookupError.errorName;
  }
}

export class HarnessParamsRefreshUnavailableError extends LittleHarnessError {
  declare readonly code: "params_refresh_unavailable";

  constructor() {
    super("The session parameters could not be refreshed. Ask the person to send a new message.",
      "params_refresh_unavailable");
    this.name = "HarnessParamsRefreshUnavailableError";
  }
}
