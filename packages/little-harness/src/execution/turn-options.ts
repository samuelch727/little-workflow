import { HarnessInputError } from "../errors.js";
import type {
  HarnessAgentOptions,
  HarnessEventHandler,
  CreateHarnessOptions,
  HarnessSession,
  HarnessTrigger,
  HarnessTurnContext,
  HarnessTurnMetadata,
} from "../types.js";
import { prepareSnapshotTurn, type SnapshotResumeContext } from "./snapshot-turn.js";

/** The turn options a `generateHarness` or `streamHarness` call reads: the per-run overrides and `onEvent`. */
type TurnCallOptions = HarnessAgentOptions & {
  harness: { config: Pick<CreateHarnessOptions<any, any>, "inputTypes" | "turnOptions"> };
  extraBody?: unknown;
  trigger?: HarnessTrigger | undefined;
  onEvent?: HarnessEventHandler | undefined;
};

const OVERRIDE_KEYS = [
  "executionSnapshot",
  "codeFlow",
  "toolGate",
  "model",
  "reasoning",
  "system",
  "temperature",
  "maxOutputTokens",
  "stopWhen",
  "prepareStep",
  "contextPolicy",
  "progressCheck",
  "contextSummaryModel",
  "toolChoice",
  "activeTools",
  "providerOptions",
  "headers",
  "maxRetries",
  "toolResultSpooling",
  "turnLimits",
] as const satisfies readonly (keyof HarnessAgentOptions)[];

/** What the hook said about the turn, kept with the turn's options. */
export type TurnDecision = {
  readonly turnMetadata?: HarnessTurnMetadata;
  readonly turnPin?: unknown;
};

/**
 * Apply the harness's `turnOptions` hook to one turn, after its session is known and before
 * anything runs. What the call passed wins over what the hook returned; `runtime` and `trace`
 * merge with the call's on top, and both `onEvent`s run, the hook's first. A continued turn's
 * hook gets the parked turn's `pin` and `metadata` in `resumed`, and keeps them when it returns
 * none of its own.
 */
export async function withTurnOptions<T extends TurnCallOptions>(
  options: T,
  session: HarnessSession,
  resumed?: SnapshotResumeContext,
): Promise<T & TurnDecision> {
  const hookResume = resumed === undefined ? undefined : {
    continuationId: resumed.continuationId,
    ...(resumed.pin === undefined ? {} : { pin: resumed.pin }),
    ...(resumed.metadata === undefined ? {} : { metadata: resumed.metadata }),
  };
  const resolved = await resolveTurnOptions(options, session, hookResume);
  if (resolved.toolGate !== undefined && resolved.codeFlow !== undefined) {
    throw new HarnessInputError("toolGate requires the standard Harness tool dispatcher. Pinned code flows use a separate dispatcher.");
  }
  if (resolved.codeFlow && (resolved.executionSnapshot !== undefined || resumed !== undefined)) {
    throw new HarnessInputError("Pinned code flow requires a fresh inline turn with its own admission.");
  }
  return prepareSnapshotTurn(resolved, session, resumed);
}

async function resolveTurnOptions<T extends TurnCallOptions>(
  options: T,
  session: HarnessSession,
  resumed?: HarnessTurnContext["resumed"],
): Promise<T & TurnDecision> {
  const hook = options.harness.config.turnOptions;
  const kept = decision(resumed?.metadata, resumed?.pin);
  if (hook === undefined) return { ...options, ...kept };
  const overrides = await hook({
    sessionId: session.id,
    session,
    ...(options.harness.config.inputTypes === undefined ? {} : { harness: options.harness }),
    ...(options.extraBody === undefined ? {} : { extraBody: options.extraBody }),
    // Present even without a gate, so a hook can verify it received the caller's choice.
    toolGate: options.toolGate,
    ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
    ...(resumed === undefined ? {} : { resumed }),
  });
  if (overrides === undefined || overrides === null) return { ...options, ...kept };
  const out: T & TurnDecision = {
    ...options,
    ...decision(overrides.metadata ?? resumed?.metadata, overrides.pin ?? resumed?.pin),
  };
  const target = out as Record<string, unknown>;
  for (const key of OVERRIDE_KEYS) {
    if (target[key] === undefined && overrides[key] !== undefined) target[key] = overrides[key];
  }
  if (overrides.runtime !== undefined) out.runtime = { ...overrides.runtime, ...options.runtime };
  if (overrides.trace !== undefined) out.trace = { ...overrides.trace, ...options.trace };
  const hookEvent = overrides.onEvent;
  const callEvent = options.onEvent;
  if (hookEvent !== undefined) {
    out.onEvent =
      callEvent === undefined
        ? hookEvent
        : async (event, context) => {
            if (context === undefined) {
              await hookEvent(event);
              await callEvent(event);
            } else {
              await hookEvent(event, context);
              await callEvent(event, context);
            }
          };
  }
  return out;
}

function decision(metadata: HarnessTurnMetadata | undefined, pin: unknown): TurnDecision {
  return {
    ...(metadata === undefined ? {} : { turnMetadata: metadata }),
    ...(pin === undefined ? {} : { turnPin: pin }),
  };
}
