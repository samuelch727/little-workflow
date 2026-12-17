export type CodeRunLimits = {
  /** Total time a command can occupy the sandbox, including any adapter queue. */
  readonly capMs?: number;
  /** Time before a still-running command can be handed back as a session task. */
  readonly checkInMs?: number;
};

export function resolveCodeRunLimits(limits: CodeRunLimits | undefined): Required<CodeRunLimits> {
  return {
    capMs: timerDelay(limits?.capMs ?? 600_000, "capMs"),
    checkInMs: timerDelay(limits?.checkInMs ?? 30_000, "checkInMs"),
  };
}

function timerDelay(value: number, name: keyof CodeRunLimits): number {
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new RangeError(`codeRuns.${name} must be a positive timer delay in milliseconds.`);
  }
  return value;
}

export function codeRunDeadlineMessage(capMs: number): string {
  return `Command reached the host cap of ${capMs} ms.`;
}
