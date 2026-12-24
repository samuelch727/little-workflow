import type { LanguageModel } from "ai";
import { HarnessInputError } from "../errors.js";
import { checkedReasoning, type HarnessReasoning } from "../reasoning.js";
import { concreteModel, type AgentModelBinding } from "../sub-agents/definitions.js";

export const DEFAULT_JUDGMENT = `Look for evidence of progress since the start, not only at the last few steps. What the agent says about its progress is a claim, not evidence.`;

export type HarnessProgressCheckAgent = {
  readonly instructions?: string;
  /** An installed role, exact installed model ID, or the turn's model (inherit). */
  readonly model?: LanguageModel;
  readonly effort?: HarnessReasoning;
};

export type HarnessProgressCheck = boolean | {
  readonly firstAtStep?: number;
  readonly agent?: HarnessProgressCheckAgent;
};

export function progressCheckOptions(
  value: HarnessProgressCheck | undefined,
  models: ReadonlyMap<string, AgentModelBinding> | undefined,
): { firstAtStep: number; agent: HarnessProgressCheckAgent; model?: Exclude<LanguageModel, string> } | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return { firstAtStep: 30, agent: {} };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessInputError("progressCheck must be a boolean or an options object.");
  }
  const { firstAtStep = 30, agent = {} } = value;
  if (!Number.isInteger(firstAtStep) || firstAtStep < 1) {
    throw new HarnessInputError("progressCheck.firstAtStep must be a positive whole number.");
  }
  if (agent === null || typeof agent !== "object" || Array.isArray(agent) ||
      (agent.instructions !== undefined && typeof agent.instructions !== "string") ||
      (agent.model !== undefined && typeof agent.model !== "string" && !concreteModel(agent.model))) {
    throw new HarnessInputError("progressCheck.agent requires instructions, an installed model or concrete handle, and effort when specified.");
  }
  const selection = agent.model === "inherit" ? undefined : agent.model;
  const bindings = [...(models ?? [])];
  const model = typeof selection === "string"
    ? models?.get(selection)?.model ?? bindings.find(([, binding]) => binding.model.modelId === selection)?.[1].model
    : selection;
  if (typeof selection === "string" && model === undefined) {
    const names = [...new Set(bindings.flatMap(([role, binding]) => [role, binding.model.modelId]))].sort();
    throw new HarnessInputError(`Unknown progress check model ${JSON.stringify(selection)}. Installed names: ${names.join(", ") || "none"}. Use "inherit" to use the turn model.`);
  }
  return {
    firstAtStep, agent: { ...agent, ...(agent.effort === undefined ? {} : { effort: checkedReasoning(agent.effort) }) },
    ...(model === undefined ? {} : { model }),
  };
}
