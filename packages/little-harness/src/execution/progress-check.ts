import type { LanguageModel, LanguageModelUsage, ModelMessage, StepResult, ToolSet } from "ai";
import { sha256Digest } from "../events/durability.js";
import { createEventId } from "../ids.js";
import type { SharedAgentBudget } from "../sub-agents/meter.js";
import { redactionReasonForMetadataKey } from "../trace/redaction.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type { HarnessEventInput } from "../types.js";
import { waitForBudgetOperation } from "./logical-turn-budget.js";
import { parkedThisStep } from "./park-resume.js";
import type { progressCheckOptions } from "./progress-check-options.js";
import type { ProgressAnswer, ProgressCheckUsage } from "./progress-check-runner.js";
import { progressConversation, progressRunFiles, progressStep, type ProgressStep } from "./progress-check-transcript.js";
import { blocksProgressCheck } from "./turn-budget.js";
import type { HarnessTurnLimits, TurnLimiter } from "./turn-limits.js";

type Check = {
  id: string;
  lookedAtStep: number;
  trigger: "schedule" | "repeat";
  startedAt: number;
  controller: AbortController;
  usage: ProgressCheckUsage;
  answeredAt?: number;
  answer?: ProgressAnswer;
  skipReason?: "cost-cap" | "unavailable-price";
  pending?: Promise<void>;
};

export function progressCheckTurn(input: {
  options: NonNullable<ReturnType<typeof progressCheckOptions>>;
  model: LanguageModel;
  messages: readonly ModelMessage[];
  instructions: string;
  tools: ToolSet;
  limits: HarnessTurnLimits | undefined;
  addCheckerCost: TurnLimiter["addCheckerCost"];
  budget: SharedAgentBudget | undefined;
  signal: AbortSignal | undefined;
  beforeInvocation(): Promise<void>;
  trace: ResolvedHarnessTraceOptions;
  emit(event: HarnessEventInput<"harness.progress_check.completed">): Promise<void>;
}) {
  const { firstAtStep, agent } = input.options;
  const model = input.options.model ?? input.model;
  const conversation = progressConversation(input.messages);
  const arrivals: { step: number; text: string }[] = [];
  // A worker without a host debit quote can have an unknown price while in flight.
  const waitForCheck = input.limits?.accounting === "logical-turn" && input.limits.maxCostUsd !== undefined;
  let skipReason: Check["skipReason"];
  const steps: ProgressStep[] = [];
  let interval = firstAtStep;
  let scheduledAt = firstAtStep;
  let current: Check | undefined;
  let repeated = 0;
  let previousCall: string | undefined;

  function finish(check: Check, status: "answered" | "failed" | "cancelled" | "skipped", appliedAtStep: number | null = null) {
    if (current !== check) return;
    current = undefined;
    const answer = check.answer;
    const capture = input.trace.content.captureModelMessages;
    const { costUsd, durationMs: _duration, ...usage } = check.usage;
    void input.emit({
      type: "harness.progress_check.completed",
      occurrenceId: check.id,
      stepId: `step_${check.lookedAtStep}`,
      metadata: {
        lookedAtStep: check.lookedAtStep, appliedAtStep, trigger: check.trigger, status,
        decision: answer?.decision ?? "continue",
        ...(check.skipReason !== undefined ? { reason: check.skipReason }
          : capture && answer && !redactionReasonForMetadataKey("reason", input.trace) ? { reason: answer.reason } : {}),
        ...(capture && answer && !redactionReasonForMetadataKey("note", input.trace) ? { note: answer.note } : {}),
        model: typeof model === "string" ? model : model.modelId,
        usage, costUsd, durationMs: (check.answeredAt ?? Date.now()) - check.startedAt,
      },
    }).catch(() => { /* A progress event is never a required worker checkpoint. */ });
  }

  function scheduleNext(check: Check, answeredContinue = false) {
    if (answeredContinue && check.trigger === "schedule") {
      interval *= 2;
      scheduledAt = check.lookedAtStep + interval;
      return;
    }
    const lastStep = steps.at(-1)?.step ?? check.lookedAtStep;
    if (scheduledAt <= lastStep) scheduledAt = lastStep + interval;
  }

  async function run(check: Check, observed: readonly ProgressStep[], observedUsage: LanguageModelUsage) {
    const signal = input.signal ? AbortSignal.any([input.signal, check.controller.signal]) : check.controller.signal;
    try {
      // On resume, don't even ask for another price after an interrupted or mispriced call.
      // The ledger repeats this check under the reservation lock.
      if (waitForCheck && input.budget &&
          (await input.budget.ledger.inspect(input.budget.ref)).agentAttempts?.some(blocksProgressCheck)) {
        skipReason = check.skipReason = "cost-cap";
        scheduleNext(check);
        finish(check, "skipped");
        return;
      }
      const { runProgressCheck } = await import("./progress-check-runner.js");
      signal.throwIfAborted();
      const task = [conversation.task, ...arrivals.filter(arrival => arrival.step <= check.lookedAtStep)
        .map(({ step, text }) => `## Inbox at step ${step}\n\n${text}`)].join("\n\n");
      const files = progressRunFiles(task, conversation.earlier, input.instructions, input.tools, observed);
      if (input.limits?.price !== undefined) check.usage.costUsd = 0;
      const answer = await runProgressCheck({
        id: check.id, step: check.lookedAtStep, files, model,
        ...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
        ...(agent.effort === undefined ? {} : { effort: agent.effort }),
        usage: check.usage, observedUsage, limits: input.limits, addCheckerCost: input.addCheckerCost, budget: input.budget, signal,
        beforeInvocation: input.beforeInvocation,
      });
      if (current !== check) return;
      signal.throwIfAborted();
      check.answeredAt = Date.now();
      if (answer !== undefined && "skipped" in answer) {
        check.skipReason = answer.skipped;
        if (answer.unpricedResponse) skipReason = answer.skipped;
        scheduleNext(check);
        finish(check, answer.unpricedResponse ? "failed" : "skipped");
        return;
      }
      if (answer !== undefined) check.answer = answer;
      if (answer === undefined || answer.decision === "continue") {
        scheduleNext(check, answer?.decision === "continue");
        finish(check, answer === undefined ? "failed" : "answered");
      }
    } catch {
      if (current !== check) return;
      scheduleNext(check);
      finish(check, signal.aborted ? "cancelled" : "failed");
    }
  }

  function close() {
    if (current === undefined) return;
    const check = current;
    check.controller.abort();
    finish(check, check.answer === undefined ? "cancelled" : "answered");
  }

  return {
    recordMessage(stepNumber: number, text: string) {
      arrivals.push({ step: stepNumber + 1, text });
    },
    completed(result: StepResult<ToolSet>, earlier = false) {
      if (input.signal?.aborted || result.toolCalls.length === 0 || parkedThisStep({ steps: [result] })) {
        close();
        return;
      }
      try {
        const step = progressStep(result);
        steps.push(step);
        let repeatDue = false;
        if (step.calls.length === 0) repeated = 0;
        for (const call of step.calls) {
          const outcome = step.results.find(item => item.toolCallId === call.toolCallId);
          const fingerprint = outcome === undefined ? undefined
            : sha256Digest([call.toolName, call.input ?? null, outcome.status, outcome.value ?? null]);
          repeated = fingerprint === undefined ? 0 : fingerprint === previousCall ? repeated + 1 : 1;
          previousCall = fingerprint;
          repeatDue ||= repeated === 4;
        }
        if (earlier) {
          // Look again as far from here as if the checks up to now had all said to continue.
          if (step.step >= scheduledAt) {
            interval *= 2;
            scheduledAt = step.step + interval;
          }
          return;
        }
        if (current || (!repeatDue && step.step < scheduledAt)) return;
        const check: Check = {
          id: createEventId(), lookedAtStep: step.step, trigger: step.step >= scheduledAt ? "schedule" : "repeat",
          startedAt: Date.now(), controller: new AbortController(),
          usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0, toolCalls: 0, costUsd: null, durationMs: 0 },
        };
        current = check;
        if (skipReason === undefined) check.pending = run(check, steps.slice(), result.usage);
        else {
          check.skipReason = skipReason;
          scheduleNext(check);
          finish(check, "skipped");
        }
      } catch { /* Unreadable transcript data cannot affect the worker. */ }
    },
    async take(stepNumber: number) {
      if (waitForCheck && current?.pending) await waitForBudgetOperation(current.pending, input.signal);
      const answer = current?.answer;
      if (current === undefined || answer === undefined) return;
      interval = firstAtStep;
      scheduledAt = stepNumber - 1 + interval;
      finish(current, "answered", stepNumber);
      return answer;
    },
    close,
  };
}
