import { isStepCount, type StopCondition } from "ai";
import { parkedThisStep } from "./park-resume.js";

const CLOSING_REPLY = "Write a closing reply now. Explain what you completed, what remains, and why the turn stopped.";
/** Without it the reply speaks of a check that the user never saw. */
const UNSEEN = "The user can't see this check, so don't mention it.";
export const STEP_LIMIT_CLOSING_NOTE = `[Harness step limit reached]\n${CLOSING_REPLY}`;

/** Why a turn writes its closing reply. */
export type ClosingReason = "step-limit" | "progress-check";

export function closingModelStep(maxSteps: number | undefined, logicalStepDue?: () => Promise<boolean>) {
  let reason: ClosingReason | undefined;
  return {
    reason: () => reason,
    /** A run that continues a cut-off turn keeps the decision the turn made. */
    restore(saved: ClosingReason) { reason = saved; },
    async prepare(stepNumber: number, progress?: { decision: "continue" | "steer" | "stop"; reason: string; note: string }) {
      if (progress?.decision === "stop") {
        reason = "progress-check";
        return `[Automatic progress check: stop]\n${CLOSING_REPLY} ${UNSEEN}\nChecker's reason: ${progress.reason}${progress.note ? `\nChecker's note: ${progress.note}` : ""}`;
      }
      if ((maxSteps !== undefined && maxSteps > 1 && stepNumber === maxSteps - 1) || await logicalStepDue?.()) {
        reason = "step-limit";
        return progress?.decision === "steer" ? `${STEP_LIMIT_CLOSING_NOTE}\n[Automatic progress check: suggestion]\n${UNSEEN}\n${progress.note}` : STEP_LIMIT_CLOSING_NOTE;
      }
      if (progress?.decision === "steer") return `[Automatic progress check: suggestion]\n${UNSEEN}\n${progress.note}`;
    },
  };
}

export function appendStopCondition(current: StopCondition<any> | StopCondition<any>[] | undefined, extra: StopCondition<any> | undefined) {
  return extra === undefined ? current : [...(Array.isArray(current) ? current : current ? [current] : []), extra];
}

/** A trusted Settings limit can only shorten the loop, and a final answer or park takes precedence. */
export function snapshotSettingsStepStop(limit: number | undefined, hardLimit: number | undefined, authoredLimit: number | undefined) {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1 ||
      (hardLimit !== undefined && limit >= hardLimit) || (authoredLimit !== undefined && limit >= authoredLimit)) return;
  let reached: number | undefined;
  const stopWhen: StopCondition<any> = event => {
    if (event.steps.length < limit || !event.steps.at(-1)?.toolCalls.length || parkedThisStep(event)) return false;
    reached = event.steps.length;
    return true;
  };
  return { stopWhen, reached: () => reached };
}

/** The configured cap always applies, independently of caller stop conditions. */
export function modelStepBudget(
  maxModelSteps: number | undefined,
  caller: StopCondition<any> | StopCondition<any>[] | undefined,
  onSoftStop?: (reason: "step-limit" | "stop-condition") => void,
): StopCondition<any> {
  const cap = maxModelSteps === undefined ? undefined : isStepCount(maxModelSteps);
  const conditions = caller === undefined ? [] : Array.isArray(caller) ? caller : [caller];
  return async (event) => {
    // One composite condition makes source attribution deterministic even when both fire.
    if (await cap?.(event)) {
      if (event.steps.at(-1)?.toolCalls.length) onSoftStop?.("step-limit");
      return true;
    }
    for (const condition of conditions) {
      if (await condition(event)) {
        if (event.steps.at(-1)?.toolCalls.length) onSoftStop?.("stop-condition");
        return true;
      }
    }
    return false;
  };
}
