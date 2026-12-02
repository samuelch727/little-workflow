import { wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai";
import { compactContext, type CompactContextInput } from "./policy.js";
import type { ContextLearnedLimit } from "./types.js";

const RATE_LIMIT = /rate[ _-]?limit|too many requests|tokens per (?:minute|second)|\btpm\b|throttl/i;
// Provider wording cross-checked against pi's overflow fixtures (badlogic/pi-mono).
// These match rejected requests. A successful length finish has other meanings.
const OVERFLOW = [
  /context[ _-](?:length|window)[ _-]exceeded/i,
  /maximum (?:model )?context (?:length|window|size)/i,
  /context (?:length|window|size).{0,90}(?:exceed|too (?:long|large)|overflow|limit)/i,
  /(?:input|prompt|request|payload).{0,30}(?:too (?:long|large)|exceeds? .{0,40}(?:token|context) limit)/i,
  /(?:input|prompt|request|total) (?:length|tokens|token count).{0,60}(?:exceed|too (?:long|large)|greater than)/i,
  /reduce (?:the )?length of (?:the |your )?(?:messages|prompt)/i,
  /(?:exceeds? (?:the )?(?:model's )?available context|too many input tokens|context overflow)/i,
  /\b(?:prompt_too_long|input_too_long|request_too_large|model_context_window_exceeded)\b/i,
  /(?:exceed(?:s|ed)?|longer than|greater than).{0,45}context (?:window|length|size)/i,
  /(?:too many (?:input )?tokens|token limit (?:was )?exceeded|exceeded (?:the )?model token limit)/i,
  /(?:prompt|input).{0,70}(?:exceeds? max(?:imum)? length|exceeds? the limit of|longer than the model)/i,
  /(?:maximum|configured) (?:prompt length|context size)\s+(?:is|of)\s+[\d,]+/i,
  /input length (?:should be|must be) (?:in (?:the )?range )?\[/i,
  /\bdecoded body\b.{0,30}exceeds? [\d,]+ bytes/i,
  /^(?:HTTP\s+|[\w -]+ API error \()?413(?=[:)\s]|$)/i,
];
const LIMIT = [
  /(?:maximum|max|configured) (?:model )?context (?:length|window|size)(?:\s+is|\s+of|\s*[:=(])?\s*([\d,]+)/i,
  /(?:context|input|prompt|model) (?:token )?limit(?:\s+is|\s+of|\s*[:=])?\s*([\d,]+)/i,
  /(?:maximum|max) (?:allowed )?(?:input (?:length|tokens)|prompt (?:length|tokens)|number of input tokens)(?:\s+is|\s+of|\s*[:=])?\s*([\d,]+)/i,
  /(?:context length \(|exceeds? the limit of\s+)([\d,]+)/i,
  /([\d,]+) maximum context (?:length|size)/i,
  /input length (?:should be|must be) (?:in (?:the )?range )?\[\s*1\s*,\s*([\d,]+)/i,
  /(?:prompt|input).{0,55}(?:>|exceeds?)\s*([\d,]+)(?:\s+tokens?)?\s+maximum/i,
];

export function providerContextOverflow(error: unknown): { limit?: number } | undefined {
  const value = error as { status?: number; statusCode?: number; message?: string; responseBody?: string; code?: string } | undefined;
  const status = value?.statusCode ?? value?.status;
  const text = [typeof error === "string" ? error : value?.message, value?.responseBody, value?.code]
    .filter(part => typeof part === "string").join("\n");
  if (status === 429 || RATE_LIMIT.test(text)) return;
  if (status !== 413 && !OVERFLOW.some(pattern => pattern.test(text))) return;
  for (const pattern of LIMIT) {
    const match = pattern.exec(text);
    if (match) {
      const limit = Number(match[1]!.replaceAll(",", ""));
      if (Number.isSafeInteger(limit) && limit > 0) return { limit };
    }
  }
  return {};
}

type WrappedModel = ReturnType<typeof wrapLanguageModel>;
type CallOptions = Parameters<WrappedModel["doGenerate"]>[0];
type ModelStream = Awaited<ReturnType<WrappedModel["doStream"]>>["stream"];
type StreamPart = ModelStream extends ReadableStream<infer Part> ? Part : never;

function isOverflowPart(part: StreamPart): part is Extract<StreamPart, { type: "error" }> {
  return part.type === "error" && providerContextOverflow(part.error) !== undefined;
}

/** Wait for the first meaningful part so a rejected request can be replaced before the SDK sees it. */
async function screenStream(stream: ModelStream, onLateError: (error: unknown) => Promise<void>): Promise<ModelStream> {
  const reader = stream.getReader();
  const prefix: StreamPart[] = [];
  let done = false;
  try {
    while (prefix.length < 8) {
      const result = await reader.read();
      if (result.done) { done = true; break; }
      if (isOverflowPart(result.value)) throw result.value.error;
      prefix.push(result.value);
      if (result.value.type !== "stream-start" && result.value.type !== "response-metadata") break;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    reader.releaseLock();
    throw error;
  }
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      try {
        const next = prefix.shift();
        if (next) { controller.enqueue(next); return; }
        const result = done ? { done: true } as const : await reader.read();
        if (result.done) { reader.releaseLock(); controller.close(); return; }
        if (isOverflowPart(result.value)) await onLateError(result.value.error);
        controller.enqueue(result.value);
      } catch (error) {
        await onLateError(error);
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  });
}

function terminalOverflow(error: unknown): Error {
  // AI SDK transport retries must never resubmit a rejected or already retried context.
  const message = (error as { message?: unknown } | undefined)?.message;
  const result = new Error(typeof message === "string" ? message : String(error), { cause: error });
  if (error instanceof Error) result.name = error.name;
  return result;
}

export function contextOverflowRecovery(input: Pick<CompactContextInput, "runtime" | "sessionId" | "policy"> & {
  onRetry: (request: Pick<CompactContextInput, "messages" | "system" | "tools">) => void;
  onLearnedLimit: (limit: ContextLearnedLimit) => Promise<void>;
}) {
  let retried = false;
  const wrapped = new WeakMap<object, WrappedModel>();
  const observe = async (error: unknown) => {
    const overflow = providerContextOverflow(error);
    if (overflow?.limit !== undefined) {
      const { modelId, providerId } = input.runtime.model;
      const limit = { sessionId: input.sessionId, modelId, providerId, tokens: overflow.limit };
      try { await input.runtime.store.recordLearnedLimit?.(limit); } catch { /* Learning is advisory. */ }
      try { await input.onLearnedLimit(limit); } catch { /* The provider refusal still controls recovery. */ }
    }
    return overflow;
  };

  const retry = async <T>(params: CallOptions, call: (params: CallOptions) => PromiseLike<T>, first: () => PromiseLike<T>) => {
    try { return await first(); } catch (error) {
      const overflow = await observe(error);
      if (!overflow) throw error;
      if (retried || params.abortSignal?.aborted) throw terminalOverflow(error);
      retried = true;
      // Provider prompts are already normalized by AI SDK. Preserve provider metadata and file
      // objects untouched, and encode any user-role note or summary in the provider text format.
      const system = params.prompt.filter(message => message.role === "system");
      const original = params.prompt.filter(message => message.role !== "system");
      const messages = original as ModelMessage[];
      const request = { system, tools: params.tools, messages };
      let projected: readonly ModelMessage[];
      try {
        projected = await compactContext({
          ...request, sessionId: input.sessionId, runtime: input.runtime, policy: input.policy,
          retry: { limit: overflow.limit }, ...(params.abortSignal ? { signal: params.abortSignal } : {}),
        });
      } catch (compactionError) {
        params.abortSignal?.throwIfAborted();
        if (!(compactionError instanceof Error) || compactionError.name !== "ContextBudgetExceeded") throw compactionError;
        throw terminalOverflow(error);
      }
      if (projected === messages) throw terminalOverflow(error);
      const prompt = [...system, ...projected.map(message => message.role === "user" && typeof message.content === "string"
        ? { ...message, content: [{ type: "text" as const, text: message.content }] } : message)] as CallOptions["prompt"];
      input.onRetry({ ...request, messages: projected });
      try { return await call({ ...params, prompt }); } catch (retryError) {
        await observe(retryError);
        throw terminalOverflow(retryError);
      }
    }
  };

  return (model: LanguageModel): LanguageModel => {
    if (typeof model !== "object" || model === null || !("doGenerate" in model) || !("doStream" in model)) return model;
    const prior = wrapped.get(model);
    if (prior) return prior;
    const checked = wrapLanguageModel({ model, middleware: {
      wrapGenerate: ({ doGenerate, model: provider, params }) => retry(params, next => provider.doGenerate(next), doGenerate),
      wrapStream: ({ doStream, model: provider, params }) => {
        const screen = async (pending: ReturnType<WrappedModel["doStream"]>) => {
          const result = await pending;
          return { ...result, stream: await screenStream(result.stream, async error => { await observe(error); }) };
        };
        return retry(params, next => screen(provider.doStream(next)), () => screen(doStream()));
      },
    } });
    wrapped.set(model, checked);
    wrapped.set(checked, checked);
    return checked;
  };
}
