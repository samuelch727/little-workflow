import { isStepCount, type StopCondition } from "ai";
import { parkedThisStep } from "./park-resume.js";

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
