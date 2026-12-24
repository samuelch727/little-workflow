import { wrapLanguageModel, type LanguageModel, type LanguageModelUsage, type PrepareStepFunction } from "ai";
import { HarnessInputError } from "../errors.js";
import { sha256Digest } from "../events/durability.js";
import type { HarnessHost, HarnessOrchestrationServices } from "../types.js";
import { budgetUncertain, checkModelAdmission } from "../local-host/turn-budget-ledger.js";
import { isKnownBudgetUsage } from "./turn-budget.js";
import type { HarnessTurnBudgetLedger, HarnessTurnBudgetRef } from "./turn-budget.js";
import { combineToolSignals } from "./tool-budget.js";
import type { HarnessTurnLimits } from "./turn-limits.js";

// A cancelled stream can release the session while its priced receipt is still
// being written. A retry creates new middleware, even on the same host.
const pendingWrites = new WeakMap<HarnessTurnBudgetLedger, Map<string, Set<Promise<void>>>>();

export async function logicalTurnBudget(input: {
  readonly limits: HarnessTurnLimits | undefined;
  readonly services: HarnessOrchestrationServices | undefined;
  readonly sessionId: string;
  readonly runId: string;
  readonly resumed?: boolean;
  /** The turn goes on after a restart, which may have cut off a model call. */
  readonly interrupted?: boolean;
  readonly budgetRef?: unknown;
  readonly priorEvents: readonly { readonly type: string }[];
  readonly signal?: AbortSignal;
  readonly beforeInvocation?: () => void | Promise<void>;
  /** The checks that need no fresh authority, before a step that asks for it right after. */
  readonly beforePrepare?: () => void | Promise<void>;
  readonly modelBilling?: HarnessHost["modelBilling"];
  readonly withModelAttempt?: HarnessHost["withModelAttempt"];
}) {
  const active = input.limits?.accounting === "logical-turn";
  if (!active && input.budgetRef === undefined) return undefined;
  if (!active) budgetUncertain("A resumed logical turn cannot downgrade its budget accounting mode.");
  const ledger = input.services?.turnBudgets ?? budgetUncertain("Logical-turn limits require a host with turn-budget persistence.");
  const ref = input.budgetRef === undefined
    ? { version: "lh.turn-budget.v1", sessionId: input.sessionId, originRunId: input.runId } as const
    : input.budgetRef as HarnessTurnBudgetRef;
  if (!ref || ref.version !== "lh.turn-budget.v1" || ref.sessionId !== input.sessionId || typeof ref.originRunId !== "string") budgetUncertain("The saved logical-turn budget reference is malformed.");
  if (input.resumed && input.budgetRef === undefined) budgetUncertain("This legacy continuation has no provable logical-turn budget; no new allowance is granted.");
  const limits = input.limits!;
  await ledger.open(ref, { maxSteps: limits.maxSteps ?? null, maxCostUsd: limits.maxCostUsd ?? null }, {
    create: !input.resumed && !input.priorEvents.some(event => event.type === "harness.model.called" || event.type === "harness.model.responded"),
  });
  if (input.interrupted) await ledger.settleInterrupted?.(ref);
  // Only the provider call's own rejection may be attested, and only by the host. An abort, an
  // error inside a stream that began, or a stream without usage never reaches the verifier.
  async function invoke<T>(occurrenceId: string, provider: { provider: string; modelId: string },
    send: () => PromiseLike<T>, signal?: AbortSignal): Promise<T> {
    const call = { provider: provider.provider, modelId: provider.modelId };
    let started = false;
    const once = async (verify?: (error: unknown) => boolean | undefined) => {
      if (started) budgetUncertain("A model occurrence cannot dispatch twice.");
      started = true;
      await input.beforeInvocation?.();
      signal?.throwIfAborted();
      try { return await send(); }
      catch (error) {
        if (ledger.refuse && !signal?.aborted && !isAbort(error)) {
          let refused = false;
          try {
            const decision = verify?.(error);
            refused = decision === undefined ? limits.refusedBeforeEffect?.(error, call) === true : decision === true;
          } catch { /* Missing evidence keeps the reservation held. */ }
          if (refused && !signal?.aborted) await ledger.refuse(ref, { occurrenceId });
        }
        throw error;
      }
    };
    return input.withModelAttempt && ledger.refuse
      ? input.withModelAttempt({ ...call, occurrenceId }, once)
      : once();
  }
  const key = JSON.stringify([ref.sessionId, ref.originRunId]);
  const writes = pendingWrites.get(ledger) ?? new Map<string, Set<Promise<void>>>();
  pendingWrites.set(ledger, writes);
  function settleResponse(response: Parameters<HarnessTurnBudgetLedger["settle"]>[1], signal?: AbortSignal, billing?: Billing): Promise<void> {
    // Only wait on actual writes. A bare reservation may be orphaned.
    const pending = writes.get(key) ?? new Set<Promise<void>>();
    writes.set(key, pending);
    const settlement = Promise.resolve()
      .then(async () => {
        if (!billing) return ledger.settle(ref, response);
        const debitMicros = await billing.confirmedDebit();
        return ledger.settle(ref, { ...response, debitMicros, costUsd: Math.max(response.costUsd, debitMicros / 1e6) });
      })
      .finally(() => {
        pending.delete(settlement);
        if (!pending.size) writes.delete(key);
      });
    pending.add(settlement);
    return waitForBudgetOperation(settlement, signal);
  }
  async function waitForParentSettlement(signal?: AbortSignal): Promise<void> {
    while (writes.has(key)) {
      const pending = writes.get(key)!;
      await waitForBudgetOperation(Promise.all(pending).then(() => undefined), signal);
    }
    signal?.throwIfAborted();
  }
  async function reserve(provider: { provider: string; modelId: string }, signal?: AbortSignal, upperMicros?: number) {
    // The request itself asks again after this hold.
    const prepare = input.beforePrepare ?? input.beforeInvocation;
    await prepare?.();
    while (limits.maxCostUsd !== undefined && writes.has(key)) {
      await waitForParentSettlement(signal);
      // A trusted guard may have changed during the write.
      await prepare?.();
    }
    signal?.throwIfAborted();
    return ledger.reserve(ref, { runId: input.runId, model: `${provider.provider}/${provider.modelId}`,
      ...(upperMicros === undefined ? {} : { upperMicros }) });
  }
  type Billing = NonNullable<ReturnType<NonNullable<HarnessHost["modelBilling"]>>>;
  async function dispatch<T>(handle: object, provider: { provider: string; modelId: string },
    send: () => PromiseLike<T>, signal?: AbortSignal) {
    const billing = limits.maxCostUsd === undefined ? undefined : input.modelBilling?.(handle);
    if (!billing) {
      const occurrenceId = await reserve(provider, signal);
      return { occurrenceId, billing, result: await invoke(occurrenceId, provider, send, signal) };
    }
    if (!ledger.boundedDebits) budgetUncertain("The host ledger cannot enforce a model debit bound.");
    let occurrenceId: string | undefined;
    let requested = false;
    let started = false;
    const authorize = async (upperMicros: number) => {
      if (!started || requested || !Number.isSafeInteger(upperMicros) || upperMicros <= 0)
        budgetUncertain("Invalid or duplicate model hold.");
      requested = true;
      occurrenceId = await reserve(provider, signal, upperMicros);
      await input.beforeInvocation?.();
      signal?.throwIfAborted();
      return occurrenceId;
    };
    await waitForParentSettlement(signal);
    checkModelAdmission(await ledger.inspect(ref));
    await input.beforeInvocation?.();
    signal?.throwIfAborted();
    try {
      const result = await billing.run(authorize, async () => {
        if (started) budgetUncertain("A model occurrence cannot dispatch twice.");
        started = true;
        return await send();
      });
      if (!occurrenceId) budgetUncertain("The provider bypassed model admission.");
      return { occurrenceId, billing, result };
    } catch (error) {
      // Record an initial local refusal (or unknown transport failure) even
      // when the gateway did not get as far as requesting a paid hold.
      if (!requested && started) occurrenceId = await reserve(provider, signal, 0);
      if (!occurrenceId || signal?.aborted || isAbort(error)) throw error;
      const proof = billing.rejection(error);
      if (proof === "refused") await ledger.refuse?.(ref, { occurrenceId });
      else if (proof?.estimated === true && requested && !signal?.aborted) {
        const { inputTokens, outputTokens, debitMicros } = proof;
        const usage = knownUsage({ inputTokens: { total: inputTokens }, outputTokens: { total: outputTokens } });
        const pricedModel = provider.modelId;
        await settleResponse({ occurrenceId, estimated: true, debitMicros, costUsd: debitMicros / 1e6, usage, pricedModel,
          responseDigest: responseDigest({ occurrenceId, estimated: true, debitMicros, usage, pricedModel }) });
      }
      throw error;
    }
  }
  const wrapped = new WeakMap<object, LanguageModel>();
  const wrapModel = (model: LanguageModel): LanguageModel => {
    if (typeof model !== "object" || model === null || !("doGenerate" in model) || !("doStream" in model)) budgetUncertain("Logical-turn budgets require a concrete provider model handle, including prepareStep model overrides.");
    const cached = wrapped.get(model);
    if (cached) return cached;
    const metered = wrapLanguageModel({
      model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
      middleware: {
        async wrapGenerate({ doGenerate, model: provider, params }) {
          const signal = combineToolSignals(input.signal, params.abortSignal);
          const { occurrenceId, billing, result } = await dispatch(model, provider, doGenerate, signal);
          const usage = knownUsage(result.usage);
          const pricedModel = priceIdentity(result.response?.modelId, provider.modelId);
          const costUsd = price(limits, pricedModel, usage);
          await settleResponse({ occurrenceId, usage, costUsd, pricedModel, responseDigest: responseDigest({ usage, pricedModel, finishReason: result.finishReason, responseId: result.response?.id ?? null }) }, undefined, billing);
          return result;
        },
        async wrapStream({ doStream, model: provider, params }) {
          const signal = combineToolSignals(input.signal, params.abortSignal);
          const { occurrenceId, billing, result } = await dispatch(model, provider, doStream, signal);
          let settled = false;
          let pricedModel = priceIdentity(undefined, provider.modelId);
          return { ...result, stream: result.stream.pipeThrough(new TransformStream({
            async transform(part, controller) {
              if (part.type === "response-metadata" && part.modelId !== undefined) pricedModel = priceIdentity(part.modelId, provider.modelId);
              if (part.type === "finish") {
                if (settled) budgetUncertain("The model stream produced more than one usage receipt.");
                const usage = knownUsage(part.usage);
                const costUsd = price(limits, pricedModel, usage);
                // AI SDK starts dependent tools on model-call-end. Settle before forwarding
                // the finish, so neither the ledger nor the child needs the other to run first.
                await settleResponse({ occurrenceId, usage, costUsd, pricedModel,
                  responseDigest: responseDigest({ usage, pricedModel, finishReason: part.finishReason }),
                }, signal, billing);
                settled = true;
              }
              controller.enqueue(part);
            },
            flush() {
              if (!settled) budgetUncertain("The model stream ended without known usage; its reservation stays held.");
            },
          })) };
        },
      },
    });
    wrapped.set(model, metered);
    wrapped.set(metered, metered);
    return metered;
  };
  return {
    ref,
    ledger,
    waitForParentSettlement,
    async closingStepDue(): Promise<boolean> {
      if (limits.maxSteps === undefined || limits.maxSteps <= 1) return false;
      if (limits.maxCostUsd !== undefined) await waitForParentSettlement(input.signal);
      const state = await ledger.inspect(ref);
      if (state.caps.maxSteps !== limits.maxSteps) budgetUncertain("The saved model-step limit changed before preparation.");
      if (state.steps !== limits.maxSteps - 1) return false;
      checkModelAdmission(state);
      return true;
    },
    wrapModel,
    wrapPrepareStep(prepare: PrepareStepFunction<any> | undefined): PrepareStepFunction<any> {
      return async context => {
        const result = await prepare?.(context);
        return result?.model === undefined ? result : { ...result, model: wrapModel(result.model) };
      };
    },
  };
}

/** Cancellation ends the wait while the trusted write still accounts for observed spend. */
export async function waitForBudgetOperation(write: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return write;
  let abort!: () => void;
  try {
    await Promise.race([write, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    })]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function priceIdentity(reported: unknown, configured: string): string {
  const identity = reported === undefined ? configured : reported;
  if (typeof identity !== "string" || identity.length === 0 || identity.length > 2048) budgetUncertain("The model response has no valid pricing identity; its reservation stays held.");
  return identity;
}

function price(limits: HarnessTurnLimits, model: string, usage: LanguageModelUsage): number {
  if (!limits.price) return 0; // A step-only budget makes no priced-cost claim.
  let cost: number;
  try { cost = limits.price({ model, usage }); } catch { budgetUncertain("The model response could not be priced; its reservation stays held."); }
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) budgetUncertain("The model response has unknown or invalid pricing; its reservation stays held.");
  return cost;
}

export function knownUsage(raw: unknown): LanguageModelUsage {
  const usage = raw as { inputTokens?: { total?: number; noCache?: number; cacheRead?: number; cacheWrite?: number }; outputTokens?: { total?: number; text?: number; reasoning?: number } } | undefined;
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  if (!input || !output || !validCount(input.total) || !validCount(output.total) ||
    [input.noCache, input.cacheRead, input.cacheWrite, output.text, output.reasoning].some(value => value !== undefined && !validCount(value))) budgetUncertain("The model response has missing or invalid token usage; its reservation stays held.");
  const normalized: LanguageModelUsage = {
    inputTokens: input.total,
    outputTokens: output.total,
    totalTokens: input.total! + output.total!,
    inputTokenDetails: { noCacheTokens: input.noCache, cacheReadTokens: input.cacheRead, cacheWriteTokens: input.cacheWrite },
    outputTokenDetails: { textTokens: output.text, reasoningTokens: output.reasoning },
  };
  if (!isKnownBudgetUsage(normalized)) budgetUncertain("The model response has inconsistent token usage; its reservation stays held.");
  return normalized;
}
/** Optional compatibility fields are absent in persisted JSON; hash the same representation. */
function responseDigest(value: unknown): string { return sha256Digest(JSON.parse(JSON.stringify(value))); }
function isAbort(error: unknown): boolean { return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"); }
function validCount(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }

/** Cancellation/required-record fences also apply without opting into persistent budgets. */
export function modelInvocationGuard(input: { readonly signal?: AbortSignal; readonly beforeInvocation?: () => void | Promise<void>;
  readonly beforePrepare?: () => void | Promise<void>; readonly requireConcrete?: boolean }) {
  const wrapped = new WeakMap<object, LanguageModel>();
  const guard = async () => { await input.beforeInvocation?.(); input.signal?.throwIfAborted(); };
  const wrapModel = (model: LanguageModel): LanguageModel => {
    // Preserve legacy alias/default-provider resolution. AI SDK owns alias cancellation.
    if (typeof model !== "object" || model === null || !("doGenerate" in model) || !("doStream" in model)) {
      if (input.requireConcrete) throw new HarnessInputError("beforeInvocation requires a concrete provider model handle, including prepareStep model overrides.");
      return model;
    }
    const cached = wrapped.get(model); if (cached) return cached;
    const guarded = wrapLanguageModel({ model: model as Parameters<typeof wrapLanguageModel>[0]["model"], middleware: {
      wrapGenerate: async ({ doGenerate }) => { await guard(); return doGenerate(); },
      wrapStream: async ({ doStream }) => { await guard(); return doStream(); },
    } });
    wrapped.set(model, guarded); wrapped.set(guarded, guarded); return guarded;
  };
  return {
    wrapModel,
    wrapPrepareStep(prepare: PrepareStepFunction<any> | undefined): PrepareStepFunction<any> {
      return async context => {
        const result = await prepare?.(context);
        if (input.beforePrepare) {
          await input.beforePrepare();
          input.signal?.throwIfAborted();
        } else await guard();
        return result?.model === undefined ? result : { ...result, model: wrapModel(result.model) };
      };
    },
  };
}
