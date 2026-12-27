import { asSchema, gateway, streamText, wrapLanguageModel, type LanguageModel, type ModelMessage, type PrepareStepFunction } from "ai";
import { buildChatModelMessages } from "../runtime/messages.js";
import type { ToolFileView } from "../tool-content.js";
import type { ContextCheckpointStore, ContextCompactionHost, ContextCompactionRuntime, ContextPolicy, ContextSourceSnapshot, ContextSummarizer, ContextSummaryTrigger } from "./types.js";
import { contextSummaryReasoning } from "../reasoning.js";
import { compactContext, ContextBudgetExceeded, inMemoryContextCheckpointStore, type RebuildContextView } from "./policy.js";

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
  contextSummaryModel?: LanguageModel;
  beforeSummary?: () => Promise<void>;
}): Promise<ContextCompactionRuntime> {
  const handle = input.model as { provider?: string; modelId?: string };
  const modelId = typeof input.model === "string" ? input.model : handle.modelId ?? "unknown";
  const providerId = handle.provider ?? "unknown";
  if (input.host) {
    const resolved = await input.host.forSession({ sessionId: input.sessionId, runId: input.runId, modelId, providerId, ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }) });
    const runtime = { ...resolved, model: { ...resolved.model, ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }) } };
    return {
      ...runtime, runId: input.runId,
      ...(runtime.summarize ? { summarize: guardSummarizer(runtime.summarize, input.beforeSummary) } : {}),
      ...(runtime.summary ? { summary: { ...runtime.summary,
        summarize: guardSummarizer(runtime.summary.summarize, input.beforeSummary) } } : {}),
    };
  }
  let store: ContextCheckpointStore = inMemoryContextCheckpointStore(32);
  if (input.fallbackScope) {
    let sessions = ephemeralStores.get(input.fallbackScope);
    if (!sessions) { sessions = new Map(); ephemeralStores.set(input.fallbackScope, sessions); }
    store = sessions.get(input.sessionId) ?? store;
    sessions.delete(input.sessionId);
    sessions.set(input.sessionId, store);
    if (sessions.size > 128) sessions.delete(sessions.keys().next().value!);
  }
  const local = localSummarizer(input.localSummaryModel);
  const alternate = localSummarizer(input.contextSummaryModel);
  return {
    runId: input.runId, store,
    model: { modelId, providerId,
      ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
      ...(local ? { paidBy: "key" } : {}),
    },
    ...(local || alternate ? { localSummary: true as const } : {}),
    ...(local ? { summarize: local.summarize } : {}),
    ...(alternate ? { summary: alternate } : {}),
  };
}

function guardSummarizer(summarize: ContextSummarizer, beforeSummary?: () => Promise<void>): ContextSummarizer {
  const attempts = new Map<ContextSummaryTrigger, { id: string; reminded: boolean }>();
  return async request => {
    const trigger = request.trigger ?? "blocking";
    const attempt = attempts.get(trigger);
    if (request.reminder) {
      if (attempt?.id !== request.attemptId || attempt.reminded) throw new Error("summary_reminder_not_admitted");
      attempt.reminded = true;
    } else {
      if (attempt) throw new Error("summary_attempt_limit_per_turn");
      attempts.set(trigger, { id: request.attemptId, reminded: false });
    }
    await beforeSummary?.();
    request.signal?.throwIfAborted();
    return summarize(request);
  };
}

function localSummarizer(model: LanguageModel | undefined): ContextCompactionRuntime["summary"] {
  if (typeof model !== "object" || model === null || !("doGenerate" in model) || !("doStream" in model)) return;
  return {
    model: { modelId: model.modelId, providerId: model.provider, paidBy: "key" },
    summarize: guardSummarizer(async request => {
      const idle = new AbortController();
      const signal = request.signal ? AbortSignal.any([request.signal, idle.signal]) : idle.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reset = () => {
        clearTimeout(timer);
        if (!signal.aborted) timer = setTimeout(() => idle.abort(new Error("summary_stream_inactive")), 300_000);
      };
      let onIdle = () => {};
      const stalled = new Promise<never>((_, reject) => {
        onIdle = () => reject(idle.signal.reason);
        idle.signal.addEventListener("abort", onIdle, { once: true });
      });
      const watched = wrapLanguageModel({
        model,
        middleware: {
          async wrapStream({ doStream }) {
            reset();
            const result = await doStream();
            return { ...result, stream: result.stream.pipeThrough(new TransformStream({
              transform(part, controller) {
                reset();
                controller.enqueue(part);
              },
            })) };
          },
        },
      });
      try {
        const response = streamText({
          model: watched, instructions: request.system, prompt: request.prompt,
          maxOutputTokens: request.maxOutputTokens, maxRetries: 0, abortSignal: signal,
          ...contextSummaryReasoning(model.provider, model.modelId),
          onError: () => {},
        });
        const [text, usage] = await Promise.race([Promise.all([response.text, response.usage]), stalled]);
        return { text, inputTokens: usage.inputTokens ?? -1, outputTokens: usage.outputTokens ?? -1 };
      } finally {
        clearTimeout(timer);
        idle.signal.removeEventListener("abort", onIdle);
      }
    }),
  };
}

// Context byte counts and hashes must see the same schema before and after the
// provider resolves z.json(). Its live Zod lazy cache can then contain cycles.
function contextTools(tools: unknown): unknown {
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return tools;
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => {
    const schema = tool?.inputSchema;
    return [name, schema?.["~standard"]?.vendor === "zod"
      ? { ...tool, inputSchema: asSchema(schema).jsonSchema }
      : tool];
  }));
}

/** The compaction view immediately after the app hook, runtime hints and inbox. */
export function contextStepRequest(input: {
  runtime: Pick<ContextCompactionRuntime, "model">;
  system?: unknown;
  tools?: unknown;
}, messages: readonly ModelMessage[], result: Awaited<ReturnType<PrepareStepFunction<any>>>) {
  const change = result as { model?: { modelId?: string; provider?: string }; messages?: ModelMessage[]; system?: unknown; instructions?: unknown } | undefined;
  if (change?.model && (change.model.modelId !== input.runtime.model.modelId || change.model.provider !== input.runtime.model.providerId)) {
    throw new ContextBudgetExceeded("model_changed_after_admission", 0, 0);
  }
  return { messages: change?.messages ?? messages, system: change?.instructions ?? change?.system ?? input.system, tools: contextTools(input.tools) };
}

export async function firstContextStep(input: {
  model: LanguageModel;
  system: string;
  tools: unknown;
  messages: ModelMessage[];
  prepareStep?: PrepareStepFunction<any> | undefined;
}) {
  const { model, system, messages } = input;
  const result = await input.prepareStep?.({
    model, instructions: system, initialInstructions: system, messages,
    initialMessages: messages, responseMessages: [], steps: [], stepNumber: 0,
    toolsContext: {}, runtimeContext: {},
  });
  return contextStepRequest({
    ...input,
    runtime: { model: typeof model === "string" ? { modelId: model, providerId: "unknown" }
      : { modelId: model.modelId, providerId: model.provider } },
  }, messages, result);
}

/** Rebuild from an authoritative transcript using the waiting turn's mounted environment.
 * It already holds the session lock, so the reload must reuse its system, tools and hook.
 */
export function contextPreparationRebuilder(input: Omit<Parameters<typeof firstContextStep>[0], "messages"> & {
  stagingNotices: readonly string[];
  stagedIds: () => Promise<readonly string[]>;
  toolFiles?: ToolFileView | undefined;
}): RebuildContextView {
  return async messages => {
    const files = messages.filter(message => message.role === "user" && message.parts.some(part => part.type === "file"));
    const staged = files.length ? new Set(await input.stagedIds()) : undefined;
    if (staged && files.some(message => !staged.has(message.id))) return;
    return firstContextStep({ ...input, messages: await buildChatModelMessages(messages, {
      stripStagedFileParts: files.length > 0, stagingNotices: input.stagingNotices, toolFiles: input.toolFiles,
    }) });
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
  preparationScope?: object;
  rebuildPreparation?: RebuildContextView;
  system?: unknown;
  tools?: unknown;
  signal?: AbortSignal;
  onPrepared?: (stepNumber: number, request: { system?: unknown; tools?: unknown; messages: readonly ModelMessage[] }) => void;
}): PrepareStepFunction<any> {
  if (!input.policy) return input.prepareStep;
  const { store } = input.runtime;
  let latest: ContextSourceSnapshot | undefined;
  // A turn knows its own steps. A host must provide an authoritative snapshot to move to
  // a newer durable generation, since a new generation can also mean edits or erasure.
  let initialGeneration: ReturnType<NonNullable<ContextCheckpointStore["generation"]>> | undefined;
  const readSource = input.runtime.readSource ?? (async () => {
    const current = await store.generation?.(input.sessionId);
    if (!latest || current === undefined) return;
    if (latest.generation === current || input.runtime.inTurnGeneration?.() === current) {
      return { ...latest, generation: current };
    }
  });
  return async event => {
    if (!initialGeneration && store.generation && input.policy && input.policy.prepareAt !== false && input.policy.summaries !== false) {
      initialGeneration = store.generation(input.sessionId).catch(() => undefined);
    }
    const generation = await initialGeneration;
    const result = await input.prepareStep(event);
    const request = contextStepRequest(input, event.messages, result);
    if (generation !== undefined) latest = { ...request, generation };
    const messages = await compactContext({
      ...request,
      policy: input.policy, runtime: input.runtime, sessionId: input.sessionId,
      ...(input.preparationScope ? { preparationScope: input.preparationScope } : {}),
      ...(input.rebuildPreparation ? { rebuildPreparation: input.rebuildPreparation } : {}),
      ...(generation !== undefined || input.runtime.readSource ? { readSource } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.onPrepared?.(event.stepNumber, { ...request, messages });
    return { ...result, messages: [...messages] };
  };
}
