import { HarnessParamsRefreshUnavailableError } from "../errors.js";
import { createEventId } from "../ids.js";
import type { HarnessEventInput, HarnessParamsSupplier, JsonObject } from "../types.js";

type RefreshOutcome = { outcome: "unavailable" } | { outcome: "refreshed"; source: "page" | "route" };

export function turnParams<TExtraBody>(options: {
  sessionId: string;
  turnId: string;
  extraBody: TExtraBody | undefined;
  supplier: HarnessParamsSupplier | undefined;
  abortSignal: AbortSignal | undefined;
  beforeInvocation: () => Promise<void>;
  emit: (event: HarnessEventInput<"harness.params.refresh">) => Promise<void>;
}) {
  const controller = new AbortController();
  const signal = options.abortSignal === undefined
    ? controller.signal : AbortSignal.any([controller.signal, options.abortSignal]);
  let refreshed: { extraBody: TExtraBody } | undefined;
  let inFlight: Promise<JsonObject> | undefined;

  async function refresh(): Promise<JsonObject> {
    let metadata: RefreshOutcome = { outcome: "unavailable" };
    try {
      if (options.supplier === undefined) throw new HarnessParamsRefreshUnavailableError();
      signal.throwIfAborted();
      await options.beforeInvocation();
      signal.throwIfAborted();
      const { params, source } = await options.supplier({ sessionId: options.sessionId, turnId: options.turnId, signal });
      signal.throwIfAborted();
      if (source !== "page" && source !== "route") throw new HarnessParamsRefreshUnavailableError();
      const initial = options.extraBody;
      // A host opting in adds a params field to the same extraBody shape it supplied.
      refreshed = { extraBody: { ...(typeof initial === "object" && initial !== null ? initial : {}), params } as TExtraBody };
      metadata = { outcome: "refreshed", source };
      return params;
    } catch {
      // A host's failure can contain its own request or parameters. Expose only the public error.
      throw new HarnessParamsRefreshUnavailableError();
    } finally {
      await options.emit({ type: "harness.params.refresh", occurrenceId: createEventId(), metadata }).catch(() => {});
    }
  }

  return {
    refreshParams() {
      // Defer the supplier until the shared promise has been published to all callers.
      inFlight ??= Promise.resolve().then(refresh).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    refreshedToolContext: () => refreshed,
    stop: () => controller.abort(),
  };
}
