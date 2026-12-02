import { gateway, streamText, type LanguageModel, type ModelMessage, type PrepareStepFunction } from "ai";
import type { ContextCheckpointStore, ContextCompactionHost, ContextCompactionRuntime, ContextPolicy } from "./types.js";
import { compactContext, ContextBudgetExceeded, inMemoryContextCheckpointStore } from "./policy.js";

const ephemeralStores = new WeakMap<object, Map<string, ContextCheckpointStore>>();

export function contextLanguageModel(model: LanguageModel): LanguageModel {
  return typeof model === "string" ? (globalThis.AI_SDK_DEFAULT_PROVIDER ?? gateway).languageModel(model) : model;
}

export async function resolveContextRuntime(input: {
  host?: ContextCompactionHost;
  sessionId: string;
  runId: string;
  model: unknown;
  maxOutputTokens?: number;
  fallbackScope?: object;
  localSummaryModel?: LanguageModel;
  beforeSummary?: () => Promise<void>;
}): Promise<ContextCompactionRuntime> {
  const handle = input.model as { provider?: string; modelId?: string };
  const modelId = typeof input.model === "string" ? input.model : handle.modelId ?? "unknown";
  const providerId = handle.provider ?? "unknown";
  if (input.host) {
    const resolved = await input.host.forSession({ sessionId: input.sessionId, runId: input.runId, modelId, providerId, ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }) });
    const runtime = { ...resolved, model: { ...resolved.model, ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }) } };
    const summarize = runtime.summarize;
    if (!summarize) return { ...runtime, runId: input.runId };
    let attemptId: string | undefined;
    let reminded = false;
    return { ...runtime, runId: input.runId, summarize: async request => {
      if (request.reminder) {
        if (reminded || attemptId !== request.attemptId) throw new Error("summary_reminder_not_admitted");
        reminded = true;
      } else {
        if (attemptId !== undefined) throw new Error("summary_attempt_limit_per_turn");
        attemptId = request.attemptId;
      }
      await input.beforeSummary?.();
      return summarize(request);
    } };
  }
  let store = inMemoryContextCheckpointStore(32);
  if (input.fallbackScope) {
    let sessions = ephemeralStores.get(input.fallbackScope);
    if (!sessions) { sessions = new Map(); ephemeralStores.set(input.fallbackScope, sessions); }
    store = sessions.get(input.sessionId) ?? store;
    sessions.delete(input.sessionId);
    sessions.set(input.sessionId, store);
    if (sessions.size > 128) sessions.delete(sessions.keys().next().value!);
  }
  const local = input.localSummaryModel;
  const canSummarize = typeof local === "object" && local !== null && "doGenerate" in local && "doStream" in local;
  return {
    runId: input.runId, store,
    model: { modelId, providerId,
      ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
      ...(canSummarize ? { paidBy: "key" } : {}),
    },
    ...(canSummarize ? {
      localSummary: true as const,
      summarize: async request => {
        const response = streamText({
          model: local, instructions: request.system, prompt: request.prompt,
          maxOutputTokens: request.maxOutputTokens, maxRetries: 0,
          ...(request.signal ? { abortSignal: request.signal } : {}),
          onError: () => {},
        });
        const [text, usage] = await Promise.all([response.text, response.usage]);
        return { text, inputTokens: usage.inputTokens ?? -1, outputTokens: usage.outputTokens ?? -1 };
      },
    } : {}),
  };
}
/** App hook + runtime hints + inbox first, context projection second, invocation guard last.
 * A hook may not switch the model underneath an admitted window/pricing contract.
 */
export function contextPrepareStep(input: {
  prepareStep: PrepareStepFunction<any>;
  policy?: false | ContextPolicy | undefined;
  runtime: ContextCompactionRuntime;
  sessionId: string;
  system?: unknown;
  tools?: unknown;
  signal?: AbortSignal;
  onPrepared?: (stepNumber: number, request: { system?: unknown; tools?: unknown; messages: readonly ModelMessage[] }) => void;
}): PrepareStepFunction<any> {
  if (!input.policy) return input.prepareStep;
  return async event => {
    const result = await input.prepareStep(event);
    const change = result as { model?: { modelId?: string; provider?: string }; messages?: ModelMessage[]; system?: unknown; instructions?: unknown } | undefined;
    if (change?.model && (change.model.modelId !== input.runtime.model.modelId || change.model.provider !== input.runtime.model.providerId)) throw new ContextBudgetExceeded("model_changed_after_admission", 0, 0);
    const system = change?.instructions ?? change?.system ?? input.system;
    const messages = await compactContext({
      policy: input.policy,
      runtime: input.runtime,
      sessionId: input.sessionId,
      messages: change?.messages ?? event.messages,
      system,
      tools: input.tools,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.onPrepared?.(event.stepNumber, { messages, system, tools: input.tools });
    return { ...result, messages: [...messages] };
  };
}
