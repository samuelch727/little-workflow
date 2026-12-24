import { wrapLanguageModel, type LanguageModelUsage } from "ai";
import { sha256Digest } from "../events/durability.js";
import { knownUsage } from "../execution/logical-turn-budget.js";
import type { HarnessTurnBudgetLedger, HarnessTurnBudgetRef } from "../execution/turn-budget.js";
import { HarnessTurnLimitError, type HarnessTurnLimits } from "../execution/turn-limits.js";
import { observeReasoningInvocation } from "../reasoning.js";
import type { AgentRunnerIO, AgentUsage, ResolvedAgentRun } from "./contract.js";

export type SharedAgentBudget = {
  ref: HarnessTurnBudgetRef;
  ledger: HarnessTurnBudgetLedger;
  waitForParentSettlement(signal: AbortSignal): Promise<void>;
};

export class AgentBoundaryError extends Error {
  constructor(readonly detail: string, readonly denied = false) { super(detail); }
}

export function childModel(options: {
  kind?: "check";
  model: AgentRunnerIO["model"];
  run: Pick<ResolvedAgentRun, "runId" | "budgetUsd" | "tools" | "effort"> & { model: Pick<ResolvedAgentRun["model"], "id"> };
  limits: HarnessTurnLimits | undefined;
  budget: SharedAgentBudget | undefined;
  usage: AgentUsage;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  onResponseUsage?(usage: LanguageModelUsage | undefined, costUsd: number | null): void;
}): AgentRunnerIO["model"] {
  const { model, run, limits, budget, usage, signal, assertCurrent } = options;
  const capped = run.budgetUsd !== null || limits?.maxCostUsd !== undefined;
  const ledger = budget?.ledger.agents;
  const ref = budget?.ref;
  return wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: {
      async wrapGenerate({ doGenerate, params }) {
        await assertCurrent();
        const index = usage.modelCalls;
        const identity = { runId: run.runId, index };
        let upperUsd: number | null = null;
        if (capped) {
          if (!ledger || !ref || !limits?.subAgentMaxCostUsd || !limits.price ||
              (options.kind === "check" && !ledger.boundedChecks)) {
            throw new AgentBoundaryError("budget_authority_unavailable");
          }
          try {
            const { abortSignal: _signal, ...billableRequest } = params;
            upperUsd = limits.subAgentMaxCostUsd({
              model: run.model.id, provider: model.provider, effort: structuredClone(run.effort.level),
              request: structuredClone(billableRequest),
            }) ?? null;
          } catch {
            throw new AgentBoundaryError("price_bound_unavailable");
          }
          if (upperUsd === null || !Number.isFinite(upperUsd) || upperUsd < 0) {
            throw new AgentBoundaryError("price_bound_unavailable");
          }
        }
        if (budget && ledger) {
          try {
            if (capped) {
              await budget.waitForParentSettlement(signal);
              await assertCurrent();
            }
            await ledger.reserve(budget.ref, { ...identity, upperUsd, callUsd: run.budgetUsd,
              ...(options.kind === "check" ? { kind: "check" } : {}) });
          } catch (error) {
            if (error instanceof HarnessTurnLimitError && error.reason === "BudgetStateUnavailable") {
              throw new AgentBoundaryError("budget_authority_unavailable");
            }
            throw error;
          }
        }
        try {
          await assertCurrent();
        } catch (error) {
          if (ledger && ref) await ledger.close(ref, identity, "refused");
          throw error;
        }
        usage.modelCalls++;
        let applied = false;
        let response: Awaited<ReturnType<typeof doGenerate>>;
        try {
          response = await observeReasoningInvocation(run.effort.level, doGenerate, used => { applied = used; });
        } catch (error) {
          let refused = false;
          if (!signal.aborted && !(error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) {
            try {
              refused = limits?.refusedBeforeEffect?.(error, { provider: model.provider, modelId: model.modelId }) === true;
            } catch { /* A failed attestation leaves metering unresolved. */ }
          }
          if (!refused) usage.costUsd = null;
          if (ledger && ref) await ledger.close(ref, identity, refused ? "refused" : "uncertain");
          throw new AgentBoundaryError(refused ? "provider_refused" : "provider_unavailable");
        }

        let observed;
        let cost: number | null = null;
        try {
          observed = knownUsage(response.usage);
          const price = limits?.price?.({ model: response.response?.modelId ?? run.model.id, usage: observed });
          if (price !== undefined && Number.isFinite(price) && price >= 0) cost = price;
        } catch { /* An unknown usage or price is never treated as free. */ }
        if (observed) {
          usage.inputTokens += observed.inputTokens!;
          usage.outputTokens += observed.outputTokens!;
        }
        usage.costUsd = usage.costUsd === null || cost === null ? null : usage.costUsd + cost;
        const overBound = upperUsd !== null && cost !== null && cost > upperUsd;
        const uncertain = !observed || (upperUsd !== null && cost === null) || (overBound && options.kind !== "check");
        if (ledger && ref) {
          await ledger.close(ref, identity, !uncertain && observed ? {
            usage: observed, costUsd: cost,
            responseDigest: sha256Digest(JSON.parse(JSON.stringify({
              usage: observed, finishReason: response.finishReason, content: response.content,
              model: response.response?.modelId ?? run.model.id, responseId: response.response?.id ?? null,
            }))),
          } : "uncertain");
        }
        if ((uncertain || overBound) && capped) throw new AgentBoundaryError("usage_unavailable");
        options.onResponseUsage?.(observed, cost);
        if (typeof run.effort.level === "object" && !applied) throw new AgentBoundaryError("effort_unavailable");
        await assertCurrent();
        if (response.content.some(part => part.type === "tool-call" && !run.tools.includes(part.toolName))) {
          throw new AgentBoundaryError("tool_denied", true);
        }
        // Provider warnings can include raw request details. The SDK-facing view keeps only
        // the response data needed by the child loop after host accounting has settled.
        const { request: _request, response: _response, ...result } = response;
        return { ...result, warnings: [] };
      },
      async wrapStream() {
        // The in-process runner only uses complete responses. Never pass a stream through unmetered.
        throw new AgentBoundaryError("stream_unavailable");
      },
    },
  });
}

export async function availableAgentBudget(
  limits: HarnessTurnLimits | undefined, budget: SharedAgentBudget | undefined, signal: AbortSignal,
): Promise<{ usdLeft: number | null }> {
  if (limits?.maxCostUsd === undefined) return { usdLeft: null };
  if (!budget?.ledger.agents) throw new AgentBoundaryError("budget_authority_unavailable");
  await budget.waitForParentSettlement(signal);
  const usdLeft = await budget.ledger.agents.available(budget.ref);
  if (usdLeft === null) throw new AgentBoundaryError("budget_authority_unavailable");
  return { usdLeft };
}

export function budgetStopped(error: unknown): boolean {
  return error instanceof HarnessTurnLimitError && error.reason === "CostLimitExceeded";
}
