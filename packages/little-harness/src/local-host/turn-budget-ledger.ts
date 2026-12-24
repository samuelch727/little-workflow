import type { LanguageModelUsage } from "ai";
import { join } from "node:path";
import { HarnessTurnLimitError } from "../execution/turn-limits.js";
import { blocksProgressCheck, isKnownBudgetUsage } from "../execution/turn-budget.js";
import type { AgentBudgetAttempt, HarnessTurnBudgetCaps, HarnessTurnBudgetLedger, HarnessTurnBudgetRef, HarnessTurnBudgetState } from "../execution/turn-budget.js";
import { canonicalJson, sha256Digest } from "../events/durability.js";
import { recordKey, type DurableJsonStore } from "./durable-store.js";

const MAX_RECEIPTS = 10_000;
export function budgetUncertain(message: string): never {
  throw new HarnessTurnLimitError("BudgetStateUnavailable", message, { accounting: "logical-turn", budgetState: "uncertain" });
}
function validRef(ref: HarnessTurnBudgetRef): boolean {
  return ref?.version === "lh.turn-budget.v1" && [ref.sessionId, ref.originRunId].every(value => typeof value === "string" && value.length > 0 && value.length <= 1024);
}
/** Bounded checks already count against spend while open, including after a restart. */
function attemptCost(attempt: AgentBudgetAttempt): number {
  if (attempt.state === "settled") return attempt.costUsd ?? 0;
  return attempt.kind === "check" && attempt.state !== "refused" ? attempt.upperUsd ?? 0 : 0;
}
/** Round each existing cost up and the ceiling down, including on reload. */
function remainingMicros(state: HarnessTurnBudgetState, maxCostUsd: number): number {
  const spent = state.receipts.reduce((sum, r) => sum + (r.debitMicros !== undefined && r.costUsd === r.debitMicros / 1e6
    ? r.debitMicros : Math.ceil((r.costUsd ?? 0) * 1e6)), 0)
    + (state.agentAttempts ?? []).reduce((sum, r) => sum + Math.ceil(attemptCost(r) * 1e6), 0);
  const cap = Math.floor(maxCostUsd * 1e6);
  return Number.isSafeInteger(cap) && Number.isSafeInteger(spent) ? cap - spent : -1;
}
function readState(value: unknown, ref: HarnessTurnBudgetRef): HarnessTurnBudgetState {
  const state = value as HarnessTurnBudgetState | undefined;
  if (!state || !validRef(state.ref) || canonicalJson(state.ref) !== canonicalJson(ref) || !state.caps ||
    !Number.isSafeInteger(state.steps) || state.steps < 0 || !Number.isFinite(state.costUsd) || state.costUsd < 0 ||
    !Array.isArray(state.receipts) || state.receipts.length !== state.steps || state.receipts.length > MAX_RECEIPTS ||
    !(state.caps.maxSteps === null || Number.isSafeInteger(state.caps.maxSteps) && state.caps.maxSteps > 0) ||
    !(state.caps.maxCostUsd === null || Number.isFinite(state.caps.maxCostUsd) && state.caps.maxCostUsd > 0)) budgetUncertain("The logical turn's saved budget is missing or malformed.");
  let cost = 0;
  for (const [index, receipt] of state.receipts.entries()) {
    if (!receipt || typeof receipt !== "object") budgetUncertain("The logical turn's occurrence ledger is malformed.");
    if (receipt.occurrenceId !== `${ref.originRunId}:model:${index + 1}` || typeof receipt.runId !== "string" || receipt.runId.length === 0 || receipt.runId.length > 1024 || typeof receipt.model !== "string" || receipt.model.length === 0 || receipt.model.length > 2048 ||
      !["reserved", "settled", "refused"].includes(receipt.state)) budgetUncertain("The logical turn's occurrence ledger is malformed.");
    if (receipt.state === "refused" && (receipt.refusal !== "host-attested" || ["usage", "costUsd", "responseDigest", "pricedModel"].some(key => key in receipt))) budgetUncertain("The logical turn's refused attempt is malformed.");
    if (receipt.state !== "refused" && "refusal" in receipt) budgetUncertain("The logical turn's occurrence ledger is malformed.");
    if (receipt.upperMicros !== undefined && (!Number.isSafeInteger(receipt.upperMicros) || receipt.upperMicros < 0))
      budgetUncertain("The model debit bound is malformed.");
    if ("estimated" in receipt && (receipt.estimated !== true || receipt.state !== "settled" ||
        receipt.debitMicros !== receipt.upperMicros || !(receipt.debitMicros > 0) || !receipt.model.endsWith(`/${receipt.pricedModel}`) || receipt.costUsd !== receipt.debitMicros / 1e6))
      budgetUncertain("The estimated usage lacks a matching customer debit.");
    if ("debitMicros" in receipt && (receipt.state !== "settled" || receipt.upperMicros === undefined ||
        !Number.isSafeInteger(receipt.debitMicros) || receipt.debitMicros <= 0 || receipt.debitMicros > receipt.upperMicros ||
        receipt.costUsd < receipt.debitMicros / 1e6)) budgetUncertain("The customer debit is malformed.");
    if (receipt.state === "settled") {
      if (receipt.upperMicros !== undefined && receipt.debitMicros === undefined)
        budgetUncertain("The bounded model attempt lacks a confirmed debit.");
      if (typeof receipt.pricedModel !== "string" || receipt.pricedModel.length === 0 || receipt.pricedModel.length > 2048 || typeof receipt.costUsd !== "number" || !Number.isFinite(receipt.costUsd) || receipt.costUsd < 0 || typeof receipt.responseDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(receipt.responseDigest) || !isKnownBudgetUsage(receipt.usage)) budgetUncertain("The logical turn's settled usage is malformed.");
      cost += receipt.costUsd;
    }
  }
  const attempts = state.agentAttempts ?? [];
  if (!Array.isArray(attempts)) budgetUncertain("The child attempt ledger is malformed.");
  const identities = new Set<string>();
  for (const attempt of attempts) {
    if (!attempt || typeof attempt.runId !== "string" || !attempt.runId ||
        (attempt.kind !== undefined && attempt.kind !== "check") ||
        (attempt.kind === "check" && state.caps.maxCostUsd !== null && attempt.upperUsd === null) ||
        !Number.isSafeInteger(attempt.index) || attempt.index < 0 ||
        !(attempt.upperUsd === null || isUsd(attempt.upperUsd)) ||
        !["reserved", "refused", "uncertain", "settled"].includes(attempt.state)) {
      budgetUncertain("The child attempt ledger is malformed.");
    }
    const identity = canonicalJson([attempt.runId, attempt.index]);
    if (identities.has(identity)) budgetUncertain("Duplicate child attempt receipt.");
    identities.add(identity);
    if (attempt.state === "settled") {
      if (!(attempt.costUsd === null || isUsd(attempt.costUsd)) || !isKnownBudgetUsage(attempt.usage) ||
          !/^sha256:[a-f0-9]{64}$/.test(attempt.responseDigest) ||
          (attempt.upperUsd !== null && (attempt.costUsd === null ||
            (attempt.kind !== "check" && attempt.costUsd > attempt.upperUsd)))) {
        budgetUncertain("The settled child attempt is malformed.");
      }
    }
    cost += attemptCost(attempt);
  }
  if (Math.abs(cost - state.costUsd) > 1e-10) budgetUncertain("The logical turn's saved spend does not match its receipts.");
  return state;
}
/** Cheap check before requesting a host quote. Repeated atomically in reserve. */
export function checkModelAdmission(state: HarnessTurnBudgetState): void {
  // A reserved occurrence already consumes one step, even if its usage is unknown.
  // Count-only limits need no usage proof. A spend ceiling still requires it;
  // an HTTP status or a retryable error is never a zero-cost receipt.
  if (state.caps.maxCostUsd !== null && (state.receipts.some(receipt => receipt.state === "reserved") ||
      state.agentAttempts?.some(attempt => attempt.kind !== "check" && (attempt.state === "reserved" || attempt.state === "uncertain"))))
    budgetUncertain("A model reservation has no known response usage; no fresh allowance is granted.");
  if (state.caps.maxCostUsd !== null && state.costUsd >= state.caps.maxCostUsd) throw new HarnessTurnLimitError("CostLimitExceeded", `The turn reached its cumulative cost limit of $${state.caps.maxCostUsd}.`, { costUsd: state.costUsd, steps: state.steps });
  if (state.caps.maxSteps !== null && state.steps >= state.caps.maxSteps) throw new HarnessTurnLimitError("StepLimitExceeded", `The turn reached its cumulative limit of ${state.caps.maxSteps} model calls.`, { steps: state.steps });
  if (state.steps >= MAX_RECEIPTS) budgetUncertain("The logical turn exhausted its occurrence ledger capacity.");
}

export function createTurnBudgetLedger(store: DurableJsonStore, rootDir: string): HarnessTurnBudgetLedger {
  const path = (ref: HarnessTurnBudgetRef) => join(rootDir, "turn-budgets", `${recordKey(ref)}.json`);
  const locked = async <T>(ref: HarnessTurnBudgetRef, fn: (state: HarnessTurnBudgetState | undefined, write: (state: HarnessTurnBudgetState) => Promise<void>) => Promise<T>): Promise<T> => {
    if (!validRef(ref)) budgetUncertain("The logical turn has no valid budget identity.");
    const write = store.writeJsonDurable;
    if (!write) budgetUncertain("Logical-turn accounting needs a store with durable write acknowledgements.");
    return store.withLock({ kind: "logical-turn-budget", ref }, async () => {
      const anchorPath = join(rootDir, "turn-budget-origins", `${recordKey(ref)}.json`);
      let raw: unknown;
      let anchor: unknown;
      try { raw = await store.readJson<unknown>(path(ref)); anchor = await store.readJson<unknown>(anchorPath); }
      catch { budgetUncertain("The logical turn's persisted accounting could not be read."); }
      const state = raw === undefined ? undefined : readState(raw, ref);
      if (state === undefined && anchor !== undefined || state !== undefined && anchor === undefined) budgetUncertain("Required logical-turn accounting state is missing; no new allowance is granted.");
      if (state && canonicalJson(anchor) !== canonicalJson({ ref, caps: state.caps })) budgetUncertain("The logical turn's origin journal conflicts with its accounting state.");
      return fn(state, async value => {
        if (state === undefined) await write.call(store, anchorPath, { ref, caps: value.caps });
        await write.call(store, path(ref), value);
      });
    }).catch(error => {
      if (error instanceof HarnessTurnLimitError) throw error;
      budgetUncertain("Logical-turn accounting was not durably acknowledged; no fresh allowance is granted.");
    });
  };
  const live = new Set<string>();
  const claimKey = (ref: HarnessTurnBudgetRef, attempt: { runId: string; index: number }) =>
    canonicalJson([ref, attempt.runId, attempt.index]);
  function heldCost(state: HarnessTurnBudgetState, runId?: string): number {
    if (state.receipts.some(receipt => receipt.state === "reserved")) budgetUncertain("The logical turn has unresolved spend.");
    let held = 0;
    for (const attempt of state.agentAttempts ?? []) {
      if (attempt.kind === "check") continue;
      if (attempt.state === "uncertain" || attempt.state === "settled" && attempt.costUsd === null ||
          attempt.state === "reserved" && (attempt.upperUsd === null || !live.has(claimKey(state.ref, attempt)))) {
        budgetUncertain("The logical turn has unresolved child spend.");
      }
      if (attempt.state === "reserved" && (runId === undefined || runId === attempt.runId)) held += attempt.upperUsd!;
    }
    return held;
  }

  return {
    boundedDebits: true,
    agents: {
      boundedChecks: true,
      available(ref) {
        return locked(ref, async state => {
          if (!state) budgetUncertain("The child has no logical-turn budget.");
          return state.caps.maxCostUsd === null ? null :
            Math.max(0, state.caps.maxCostUsd - state.costUsd - heldCost(state));
        });
      },
      async reserve(ref, call) {
        await locked(ref, async (state, write) => {
          if (!state) budgetUncertain("The child has no logical-turn budget.");
          const attempts = state.agentAttempts ?? [];
          if (attempts.some(attempt => attempt.runId === call.runId && attempt.index === call.index)) {
            budgetUncertain("The child attempt already has an accounting record.");
          }
          const capped = call.callUsd !== null || state.caps.maxCostUsd !== null;
          if (capped && (call.upperUsd === null || !isUsd(call.upperUsd))) {
            budgetUncertain("The child attempt has no provable price bound.");
          }
          const held = capped ? heldCost(state) : 0;
          const heldForCall = call.callUsd === null ? 0 : heldCost(state, call.runId);
          const callSpent = attempts.reduce((sum, attempt) => sum +
            (attempt.runId === call.runId && attempt.state === "settled" ? attempt.costUsd ?? 0 : 0), 0);
          const upperUsd = call.upperUsd ?? 0;
          const check = call.kind === "check";
          const cap = state.caps.maxCostUsd;
          if (check && cap !== null && (attempts.some(blocksProgressCheck) || state.costUsd + held >= cap ||
              upperUsd > (cap - state.costUsd - held) / 2 ||
              (state.receipts.some(r => r.upperMicros !== undefined) &&
                Math.ceil(upperUsd * 1e6) * 2 + Math.ceil(held * 1e6) > remainingMicros(state, cap)))) {
            throw new HarnessTurnLimitError("CostLimitExceeded", "The turn cannot admit another bounded progress check.");
          }
          if ((call.callUsd !== null && upperUsd > call.callUsd - callSpent - heldForCall) ||
              (state.caps.maxCostUsd !== null && upperUsd > state.caps.maxCostUsd - state.costUsd - held)) {
            throw new HarnessTurnLimitError("CostLimitExceeded", "The child attempt exceeds the remaining allowance.");
          }
          const attempt: AgentBudgetAttempt = { ...(check ? { kind: "check" } : {}),
            runId: call.runId, index: call.index, upperUsd: call.upperUsd, state: "reserved" };
          const updated = { ...state, costUsd: state.costUsd + attemptCost(attempt), agentAttempts: [...attempts, attempt] };
          readState(updated, ref);
          await write(updated);
          if (!check) live.add(claimKey(ref, call));
        });
      },
      async close(ref, identity, outcome) {
        await locked(ref, async (state, write) => {
          if (!state) budgetUncertain("The child has no logical-turn budget.");
          const attempts = [...(state.agentAttempts ?? [])];
          const index = attempts.findIndex(attempt => attempt.runId === identity.runId && attempt.index === identity.index);
          const attempt = attempts[index];
          if (attempt?.state !== "reserved") budgetUncertain("The child attempt has no outstanding reservation.");
          const updatedAttempt: AgentBudgetAttempt = typeof outcome === "string"
            ? { ...attempt, state: outcome } : { ...attempt, ...outcome, state: "settled" };
          attempts[index] = updatedAttempt;
          const updated = { ...state, agentAttempts: attempts,
            costUsd: state.costUsd - attemptCost(attempt) + attemptCost(updatedAttempt) };
          readState(updated, ref);
          try { await write(updated); }
          finally { live.delete(claimKey(ref, identity)); }
        }).finally(() => { live.delete(claimKey(ref, identity)); });
      },
    },
    async open(ref, caps, options) {
      await locked(ref, async (state, write) => {
        if (state) {
          if (canonicalJson(caps) !== canonicalJson(state.caps)) budgetUncertain("A logical turn cannot change its saved budget limits.");
          return;
        }
        if (!options.create) budgetUncertain("The resumed logical turn has no saved budget; it receives no new allowance.");
        const fresh = { ref, caps, steps: 0, costUsd: 0, receipts: [] };
        readState(fresh, ref);
        await write(fresh);
      });
    },
    async reserve(ref, call) {
      return locked(ref, async (state, write) => {
        if (!state) budgetUncertain("The logical turn's budget disappeared before its model call.");
        checkModelAdmission(state);
        if (!call.runId || call.runId.length > 1024 || !call.model || call.model.length > 2048) budgetUncertain("Invalid model occurrence identity.");
        const upper = call.upperMicros;
        if (upper === undefined && state.receipts.some(item => item.debitMicros !== undefined))
          budgetUncertain("A turn with customer debits needs a trusted debit bound.");
        if (upper !== undefined) {
          if (!Number.isSafeInteger(upper) || upper < 0 || state.caps.maxCostUsd === null ||
              state.agentAttempts?.some(item => item.state === "settled" && item.costUsd === null))
            budgetUncertain("The model has no provable debit bound.");
          if (upper > remainingMicros(state, state.caps.maxCostUsd))
            throw new HarnessTurnLimitError("CostLimitExceeded", "The next model hold exceeds the remaining allowance.");
        }
        const occurrenceId = `${ref.originRunId}:model:${state.steps + 1}`;
        await write({ ...state, steps: state.steps + 1, receipts: [...state.receipts, { occurrenceId, runId: call.runId, model: call.model, state: "reserved", ...(upper === undefined ? {} : { upperMicros: upper }) }] });
        return occurrenceId;
      });
    },
    async settle(ref, response) {
      await locked(ref, async (state, write) => {
        if (!state) budgetUncertain("The logical turn's budget disappeared before response accounting.");
        if (typeof response.pricedModel !== "string" || response.pricedModel.length === 0 || response.pricedModel.length > 2048 || !Number.isFinite(response.costUsd) || response.costUsd < 0 || !/^sha256:[a-f0-9]{64}$/.test(response.responseDigest) || !isKnownBudgetUsage(response.usage)) budgetUncertain("The model response has no valid known price.");
        const index = state.receipts.findIndex(receipt => receipt.occurrenceId === response.occurrenceId);
        const receipt = state.receipts[index];
        if (!receipt) budgetUncertain("A response has no prior durable model reservation.");
        if (receipt.state === "refused") budgetUncertain("Conflicting response accounting for one model occurrence.");
        if (receipt.state === "settled") {
          if (receipt.estimated !== response.estimated || receipt.debitMicros !== response.debitMicros || receipt.pricedModel !== response.pricedModel || receipt.responseDigest !== response.responseDigest || receipt.costUsd !== response.costUsd || canonicalJson(receipt.usage) !== canonicalJson(JSON.parse(JSON.stringify(response.usage)))) budgetUncertain("Conflicting response accounting for one model occurrence.");
          return;
        }
        const receipts = [...state.receipts];
        const { usage, costUsd, responseDigest, pricedModel, estimated, debitMicros } = response;
        receipts[index] = { ...receipt, usage, costUsd, responseDigest, pricedModel, state: "settled",
          ...(estimated === undefined ? {} : { estimated }), ...(debitMicros === undefined ? {} : { debitMicros }) };
        const updated = { ...state, costUsd: state.costUsd + response.costUsd, receipts };
        readState(updated, ref);
        await write(updated);
      });
    },
    async refuse(ref, refusal) {
      await locked(ref, async (state, write) => {
        if (!state) budgetUncertain("The logical turn's budget disappeared before refusal accounting.");
        const index = state.receipts.findIndex(receipt => receipt.occurrenceId === refusal.occurrenceId);
        const receipt = state.receipts[index];
        if (!receipt) budgetUncertain("A refusal has no prior durable model reservation.");
        if (receipt.state === "refused") return;
        if (receipt.state === "settled") budgetUncertain("Conflicting refusal for a model occurrence with known usage.");
        const receipts = [...state.receipts];
        receipts[index] = { occurrenceId: receipt.occurrenceId, runId: receipt.runId, model: receipt.model, state: "refused", refusal: "host-attested" };
        const updated = { ...state, receipts };
        readState(updated, ref);
        await write(updated);
      });
    },
    async settleInterrupted(ref) {
      await locked(ref, async (state, write) => {
        if (!state) budgetUncertain("The logical turn's budget is missing.");
        const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, inputTokenDetails: {}, outputTokenDetails: {} } as LanguageModelUsage;
        let costUsd = state.costUsd;
        const receipts = state.receipts.map(receipt => {
          if (receipt.state !== "reserved" || !receipt.upperMicros) return receipt;
          const spent = receipt.upperMicros / 1e6;
          costUsd += spent;
          return { ...receipt, state: "settled" as const, estimated: true as const, debitMicros: receipt.upperMicros, costUsd: spent, usage,
            pricedModel: receipt.model.slice(receipt.model.indexOf("/") + 1),
            responseDigest: sha256Digest({ interrupted: receipt.occurrenceId }) };
        });
        const agentAttempts = state.agentAttempts?.map((attempt): AgentBudgetAttempt => {
          if (attempt.kind === "check" || attempt.state !== "reserved" || attempt.upperUsd === null || live.has(claimKey(ref, attempt))) return attempt;
          costUsd += attempt.upperUsd;
          return { ...attempt, state: "settled", costUsd: attempt.upperUsd, usage,
            responseDigest: sha256Digest({ interrupted: [attempt.runId, attempt.index] }) };
        });
        const updated = { ...state, receipts, costUsd, ...(agentAttempts === undefined ? {} : { agentAttempts }) };
        if (canonicalJson(updated) === canonicalJson(state)) return;
        readState(updated, ref);
        await write(updated);
      });
    },
    async inspect(ref) {
      return locked(ref, async state => { if (!state) budgetUncertain("The logical turn's budget is missing."); return state; });
    },
  };
}

function isUsd(value: number): boolean { return Number.isFinite(value) && value >= 0; }
