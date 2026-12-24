import type { LanguageModelUsage } from "ai";

/** Trusted, opaque identity persisted with every continuation of one logical turn. */
export type HarnessTurnBudgetRef = {
  readonly version: "lh.turn-budget.v1";
  readonly sessionId: string;
  readonly originRunId: string;
};
export type HarnessTurnBudgetCaps = { readonly maxSteps: number | null; readonly maxCostUsd: number | null };
export type HarnessTurnBudgetReceipt = {
  readonly occurrenceId: string;
  readonly runId: string;
  readonly model: string;
  /**
   * A reservation is not proof that a provider was called or billed. `refused` is a reservation
   * the host attested had no effect (`turnLimits.refusedBeforeEffect`): no usage, no cost, one step.
   */
  readonly state: "reserved" | "settled" | "refused";
  /** Who said a refused attempt was free. Only the host can. */
  readonly refusal?: "host-attested";
  /** Host-proven maximum and acknowledged customer debit, in millionths of USD. */
  readonly upperMicros?: number;
  readonly debitMicros?: number;
  /** Usage came from the charged hold. The debit itself is confirmed. */
  readonly estimated?: true;
  readonly usage?: LanguageModelUsage;
  readonly costUsd?: number;
  readonly responseDigest?: string;
  /** Response-reported model identity used by the trusted price callback. */
  readonly pricedModel?: string;
};
export type AgentBudgetAttempt = {
  /** Only bounded progress checks prepay their maximum. Ordinary children omit this. */
  readonly kind?: "check";
  readonly runId: string;
  readonly index: number;
  readonly upperUsd: number | null;
} & (
  | { readonly state: "reserved" | "refused" | "uncertain" }
  | { readonly state: "settled"; readonly usage: LanguageModelUsage; readonly costUsd: number | null; readonly responseDigest: string }
);
export type AgentBudgetReceipt = Pick<Extract<AgentBudgetAttempt, { state: "settled" }>, "usage" | "costUsd" | "responseDigest">;

/** Reconstruct the stop rule from receipts, including an interrupted checker. */
export function blocksProgressCheck(attempt: AgentBudgetAttempt): boolean {
  return attempt.kind === "check" && (attempt.state === "reserved" || attempt.state === "uncertain" ||
    (attempt.state === "settled" && (attempt.costUsd === null ||
      (attempt.upperUsd !== null && attempt.costUsd > attempt.upperUsd))));
}

export type AgentBudgetLedger = {
  /** The ledger atomically reserves check bounds and keeps them across restarts. */
  readonly boundedChecks?: true;
  available(ref: HarnessTurnBudgetRef): Promise<number | null>;
  reserve(ref: HarnessTurnBudgetRef, identity: { kind?: "check"; runId: string; index: number; upperUsd: number | null; callUsd: number | null }): Promise<void>;
  close(ref: HarnessTurnBudgetRef, identity: { runId: string; index: number }, outcome: AgentBudgetReceipt | "refused" | "uncertain"): Promise<void>;
};
export type HarnessTurnBudgetState = {
  readonly ref: HarnessTurnBudgetRef;
  readonly caps: HarnessTurnBudgetCaps;
  readonly steps: number;
  /** Settled spend, including estimated debits, plus bounds for unresolved checks. */
  readonly costUsd: number;
  readonly receipts: readonly HarnessTurnBudgetReceipt[];
  readonly agentAttempts?: readonly AgentBudgetAttempt[];
};
export type HarnessTurnBudgetLedger = {
  /** Enforces customer debit bounds atomically under the turn lock. */
  readonly boundedDebits?: true;
  /** Child attempts share the same dollars and leave parent steps alone. */
  readonly agents?: AgentBudgetLedger;
  open(ref: HarnessTurnBudgetRef, caps: HarnessTurnBudgetCaps, options: { readonly create: boolean }): Promise<void>;
  reserve(ref: HarnessTurnBudgetRef, call: { readonly runId: string; readonly model: string; readonly upperMicros?: number }): Promise<string>;
  settle(ref: HarnessTurnBudgetRef, response: { readonly occurrenceId: string; readonly usage: LanguageModelUsage; readonly costUsd: number; readonly responseDigest: string; readonly pricedModel: string; readonly estimated?: true; readonly debitMicros?: number }): Promise<void>;
  /**
   * Settles a held reservation as a host-attested refusal: no usage, no cost, still one step.
   * Optional; a ledger without it keeps every unknown attempt held.
   */
  refuse?(ref: HarnessTurnBudgetRef, refusal: { readonly occurrenceId: string }): Promise<void>;
  /**
   * Counts what a restart cut off as spent up to its proven maximum: model calls with a debit
   * bound, and sub-agent calls with a price bound. Attempts without a bound stay unresolved. Only
   * the run that goes on with the turn calls it, before its first model call.
   */
  settleInterrupted?(ref: HarnessTurnBudgetRef): Promise<void>;
  inspect(ref: HarnessTurnBudgetRef): Promise<HarnessTurnBudgetState>;
};

/** Known normalized usage, including coherent totals; missing provider totals are not free calls. */
export function isKnownBudgetUsage(value: unknown): value is LanguageModelUsage {
  const usage = value as LanguageModelUsage | undefined;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens) || !count(usage.totalTokens) || usage.totalTokens !== usage.inputTokens + usage.outputTokens ||
    !usage.inputTokenDetails || !usage.outputTokenDetails) return false;
  const input = [usage.inputTokenDetails.noCacheTokens, usage.inputTokenDetails.cacheReadTokens, usage.inputTokenDetails.cacheWriteTokens];
  const output = [usage.outputTokenDetails.textTokens, usage.outputTokenDetails.reasoningTokens];
  if ([...input, ...output].some(n => n !== undefined && !count(n))) return false;
  return input.reduce<number>((sum, n) => sum + (n ?? 0), 0) <= usage.inputTokens && output.reduce<number>((sum, n) => sum + (n ?? 0), 0) <= usage.outputTokens;
}
