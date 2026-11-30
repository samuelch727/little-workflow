import { wrapLanguageModel, type PrepareStepFunction, type PrepareStepResult } from "ai";
import { checkedReasoning, observeReasoningInvocation, type HarnessReasoning } from "../reasoning.js";
import type { HarnessPrepareStepFunction } from "../types.js";

type ReasoningCode = "mapped" | "dropped" | "unsupported";
export type ReasoningStepMetadata = {
  reasoningLevel: Exclude<HarnessReasoning, { custom: string }> | "custom";
  reasoningApplied?: boolean;
  reasoningCode?: ReasoningCode;
};
type Step = { level: HarnessReasoning; applied?: boolean; unsupported?: boolean };
type SdkReasoning = NonNullable<PrepareStepResult<any>>["reasoning"];

const warningCodes = new Map<string, ReasoningCode>([
  ["compatibility", "mapped"],
  ["ignored", "dropped"],
  ["unsupported", "unsupported"],
]);

export function turnReasoning(explicit: HarnessReasoning | undefined, inherited: HarnessReasoning | undefined) {
  const fromHook = new Map<number, HarnessReasoning | "provider-default">();
  const steps = new Map<number, Step>();

  return {
    capturePrepareStep(prepare: HarnessPrepareStepFunction | undefined): PrepareStepFunction<any> | undefined {
      if (prepare === undefined) return undefined;
      return async (context) => {
        const result = await prepare(context);
        if (result == null) return undefined;
        const { reasoning, ...options } = result;
        if (reasoning !== undefined) fromHook.set(context.stepNumber, reasoning);
        return options;
      };
    },

    prepareStep(prepare: PrepareStepFunction<any>): PrepareStepFunction<any> {
      return async (context) => {
        const result = await prepare(context);
        const choice = explicit ?? fromHook.get(context.stepNumber) ?? inherited;
        if (choice === undefined) return result;

        // Existing prepareStep callers may already use AI SDK's provider-default value.
        const level = choice === "provider-default" ? "default" : checkedReasoning(choice);
        const step: Step = { level };
        steps.set(context.stepNumber, step);
        const model = result?.model ?? context.model;
        const observed = typeof model === "string" ? model : wrapLanguageModel({ model, middleware: {
          wrapGenerate: ({ doGenerate }) => observeReasoningInvocation(level, doGenerate, record),
          wrapStream: ({ doStream }) => observeReasoningInvocation(level, doStream, record),
        } });
        function record(applied: boolean, unsupported: boolean): void {
          step.applied = applied;
          step.unsupported = unsupported;
        }

        // Supply the level here so Default cannot fall back to an outer AI SDK call setting.
        const wire = choice === "provider-default"
          ? choice
          : typeof level === "string" && level !== "default" ? level : undefined;
        // AI SDK 7.0.126 forwards max at runtime, although its declaration omits it.
        return { ...result, model: observed, ...(wire === undefined ? {} : { reasoning: wire as SdkReasoning }) };
      };
    },

    responded(stepNumber: number, result: unknown): ReasoningStepMetadata | undefined {
      const step = steps.get(stepNumber);
      if (step === undefined) return undefined;
      const response = isRecord(result) ? result.response : undefined;
      const reasoningCode = warningCode(isRecord(result) ? result.warnings : undefined);
      const reasoningLevel = typeof step.level === "string" ? step.level : "custom";
      return {
        reasoningLevel,
        ...(reasoningLevel === "custom" && isRecord(response) && response.headers !== undefined
          ? { reasoningApplied: step.applied === true }
          : {}),
        ...(reasoningCode === undefined ? {} : { reasoningCode }),
      };
    },

    failed(stepNumber: number): ReasoningStepMetadata | undefined {
      const step = steps.get(stepNumber);
      if (step === undefined) return undefined;
      return {
        reasoningLevel: typeof step.level === "string" ? step.level : "custom",
        ...(step.unsupported === true ? { reasoningCode: "unsupported" } : {}),
      };
    },
  };
}

function warningCode(warnings: unknown): ReasoningCode | undefined {
  if (!Array.isArray(warnings)) return undefined;
  for (const warning of warnings) {
    if (!isRecord(warning) || typeof warning.feature !== "string") continue;
    const feature = warning.feature;
    if (feature === "reasoning" || feature.endsWith("reasoningEffort") || feature.endsWith("effort")) {
      return typeof warning.type === "string" ? warningCodes.get(warning.type) ?? "mapped" : "mapped";
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
