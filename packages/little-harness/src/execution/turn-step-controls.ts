import type { LanguageModel, ModelMessage, PrepareStepFunction, StepResult, ToolSet } from "ai";
import { HarnessInputError } from "../errors.js";
import type { HarnessSnapshotRegistry } from "../execution-snapshot.js";
import type { AgentModelBinding } from "../sub-agents/definitions.js";
import type { SharedAgentBudget } from "../sub-agents/meter.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type { HarnessEventInput } from "../types.js";
import { inboxPrepareStep, type HarnessInbox } from "./inbox.js";
import { closingModelStep } from "./model-step-budget.js";
import { progressCheckTurn } from "./progress-check.js";
import { progressCheckOptions, type HarnessProgressCheck } from "./progress-check-options.js";
import type { HarnessTurnLimits, TurnLimiter } from "./turn-limits.js";

export function turnStepControls(input: {
  enabled: boolean;
  registry: Pick<HarnessSnapshotRegistry, "progressCheck" | "workflowStepLimit"> | undefined;
  progressCheck: HarnessProgressCheck | undefined;
  model: LanguageModel;
  models: ReadonlyMap<string, AgentModelBinding> | undefined;
  limits: TurnLimiter;
  turnLimits: HarnessTurnLimits | undefined;
  budget: (SharedAgentBudget & { closingStepDue(): Promise<boolean> }) | undefined;
  workflowStepLimit: number | undefined;
  authoredWorkflowStepLimit: number | undefined;
  beforeInvocation(): Promise<void>;
  trace: ResolvedHarnessTraceOptions;
  emit(event: HarnessEventInput<"harness.progress_check.completed">): Promise<void>;
}) {
  // A snapshot's installation is the sole authority for checks and its step policy.
  const enabled = input.enabled && (!input.registry || input.registry.progressCheck !== undefined);
  const options = !enabled ? undefined : input.registry ? input.registry.progressCheck
    : progressCheckOptions(input.progressCheck, input.models);
  const maxSteps = input.limits.maxSteps;
  const authoredLimit = input.registry ? input.registry.workflowStepLimit : input.authoredWorkflowStepLimit;
  const maxModelSteps = maxSteps ?? (options === undefined ? input.workflowStepLimit ?? 20 : authoredLimit);
  const logicalLimit = maxSteps !== undefined && input.turnLimits?.accounting === "logical-turn";
  const logicalClosing = enabled && maxSteps !== undefined && maxSteps > 1 ? input.budget?.closingStepDue : undefined;
  const closingLimit = enabled && !logicalLimit ? maxModelSteps : undefined;
  const closing = closingModelStep(closingLimit, logicalClosing);
  const canClose = options !== undefined || logicalClosing !== undefined || (closingLimit !== undefined && closingLimit > 1);
  let progress: ReturnType<typeof progressCheckTurn> | undefined;

  return {
    closing,
    logicalClosing: logicalClosing !== undefined,
    maxModelSteps,
    stopWhen: canClose ? () => closing.reason() !== undefined : undefined,
    async beforeToolInvocation(check: () => void | Promise<void> = input.beforeInvocation) {
      if (closing.reason() !== undefined) throw new HarnessInputError("Tool calls are disabled for the closing reply.");
      await check();
    },
    prepareInbox<T extends PrepareStepFunction<any>>(prepareStep: T, inbox: HarnessInbox | undefined, run: {
      messages: readonly ModelMessage[];
      instructions: string;
      tools: ToolSet;
      signal: AbortSignal | undefined;
    }) {
      if (options !== undefined) {
        progress = progressCheckTurn({
          ...run, options, model: input.model, limits: input.turnLimits, addCheckerCost: input.limits.addCheckerCost,
          budget: input.budget, beforeInvocation: input.beforeInvocation, trace: input.trace, emit: input.emit,
        });
      }
      return inboxPrepareStep(prepareStep, inbox,
        // A closing step that is asked again after a restart has its note already.
        canClose ? async stepNumber => closing.reason() !== undefined ? undefined
          : closing.prepare(stepNumber, await progress?.take(stepNumber + 1)) : undefined,
        progress?.recordMessage);
    },
    /** `earlier` steps were finished by the run this one continues: they were checked then. */
    completed(step: StepResult<ToolSet>, earlier = false) {
      if (closing.reason() === undefined) progress?.completed(step, earlier);
    },
    close() { progress?.close(); },
  };
}
