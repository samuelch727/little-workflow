import { AsyncLocalStorage } from "node:async_hooks";
import { HarnessInputError, LittleHarnessError } from "./errors.js";

export const reasoningLevels = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type HarnessReasoning = (typeof reasoningLevels)[number] | { custom: string };

function isCustomReasoningName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9-]{1,24}$/.test(name);
}

function requireCustomName(name: unknown): asserts name is string {
  if (!isCustomReasoningName(name)) {
    throw new HarnessInputError("Custom reasoning requires 1 to 24 letters, digits or hyphens.", { option: "reasoning" });
  }
}

export function checkedReasoning(value: HarnessReasoning): HarnessReasoning {
  if (isRecord(value)) {
    requireCustomName(value.custom);
    return { custom: value.custom };
  }
  if (reasoningLevels.includes(value)) return value;
  throw new HarnessInputError("Unknown reasoning level.", { option: "reasoning" });
}

export class CustomReasoningUnsupportedError extends LittleHarnessError {
  constructor() {
    super("Custom reasoning requires a supported request path and a JSON object body.", "custom_reasoning_unsupported");
    this.name = "CustomReasoningUnsupportedError";
  }
}

type ReasoningInvocation = { custom: string | undefined; applied: boolean; unsupported: boolean };
const invocation = new AsyncLocalStorage<ReasoningInvocation>();

/** Establish local evidence for one model call attempt, including each retry. */
export async function observeReasoningInvocation<T>(
  reasoning: HarnessReasoning,
  invoke: () => PromiseLike<T>,
  report: (applied: boolean, unsupported: boolean) => void,
): Promise<T> {
  const state: ReasoningInvocation = {
    custom: typeof reasoning === "object" ? reasoning.custom : undefined,
    applied: false,
    unsupported: false,
  };
  return invocation.run(state, async () => {
    try {
      return await invoke();
    } finally {
      report(state.applied, state.unsupported);
    }
  });
}

const appliedHeader = "x-little-reasoning-applied";

/** Opt in to an exact custom effort for a provider's supported JSON request paths. */
export function withCustomReasoning(name: string, fetch: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
  requireCustomName(name);
  return async (input, init) => {
    const local = invocation.getStore();
    // A Harness step can override the option originally bound to this model's fetch.
    if (local !== undefined && local.custom !== name) return fetch(input, init);

    const request = input instanceof Request ? input : undefined;
    let rewritten: RequestInit;
    try {
      const path = new URL(request?.url ?? String(input)).pathname;
      const raw = init?.body === undefined && request !== undefined ? await request.clone().text() : init?.body;
      const body: unknown = typeof raw === "string" ? JSON.parse(raw) : undefined;
      if (!isRecord(body)) throw new CustomReasoningUnsupportedError();

      if (path.endsWith("/messages")) {
        body.output_config = { ...(isRecord(body.output_config) ? body.output_config : {}), effort: name };
      } else if (path.endsWith("/chat/completions")) {
        body.reasoning_effort = name;
      } else if (path.endsWith("/responses")) {
        body.reasoning = { ...(isRecord(body.reasoning) ? body.reasoning : {}), effort: name };
      } else {
        throw new CustomReasoningUnsupportedError();
      }

      const headers = new Headers(init?.headers ?? request?.headers);
      headers.delete(appliedHeader);
      headers.delete("content-length");
      rewritten = { ...init, headers, body: JSON.stringify(body) };
    } catch (error) {
      if (local !== undefined) local.unsupported = true;
      throw error instanceof CustomReasoningUnsupportedError ? error : new CustomReasoningUnsupportedError();
    }

    const upstream = request === undefined
      ? await fetch(input, rewritten)
      : await fetch(new Request(request, rewritten));
    const headers = new Headers(upstream.headers);
    headers.delete(appliedHeader);
    headers.set(appliedHeader, "1");
    const response = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    // Header copies are informational. Only this invocation can record that it rewrote a body.
    if (local !== undefined) local.applied = true;
    return response;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Summary requests use the same AI SDK reasoning mapping as ordinary turns. */
export function contextSummaryReasoning(providerId: string, modelId: string, canDisable?: boolean): { reasoning?: "none" | "low" } {
  const provider = providerId.split(".")[0];
  // Older GPT families have no reasoning option.
  if (provider === "openai" && /^(?:gpt-3|gpt-4|gpt-5-chat)/.test(modelId)) return {};
  // These adaptive-only Claude models share one output limit for thinking and text.
  // Low is supported, but does not guarantee any minimum visible output.
  if (canDisable !== true && provider === "anthropic" && /claude-(?:opus-5-5|fable-5)/.test(modelId)) {
    return { reasoning: "low" };
  }
  // The pinned Anthropic adapter maps none to between_tools on Sonnet 5.5:
  // no upfront thinking, and summaries supply no tools.
  if (canDisable ?? (provider === "deepseek" || provider === "anthropic" || provider === "openai")) {
    return { reasoning: "none" };
  }
  return {};
}
