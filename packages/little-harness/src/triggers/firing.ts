import type { TriggerSpec, TriggerWakeRefusal, TriggerWhen } from "./contract.js";

type TriggerFiringInput = Readonly<{
  when: TriggerWhen["kind"];
  fire?: TriggerSpec["fire"];
  once?: boolean;
  armed: boolean;
  lastMatched?: boolean;
  check: "unchecked" | "matched" | "unmatched" | "failed" | "skipped";
  wake: "idle" | "in_flight" | "pending";
  queue: "available" | TriggerWakeRefusal["reason"];
}>;

type TriggerFiringDecision = Readonly<{
  action: "fire" | "fold" | "hold" | "nothing";
  lastMatched: boolean | undefined;
  disarm: boolean;
  failure?: "permanent_refusal";
}>;

/** Classify a new occurrence. The caller applies `disarm` only after persisting the wake intent. */
export function decideTriggerFire(input: TriggerFiringInput): TriggerFiringDecision {
  const nothing = { action: "nothing", lastMatched: input.lastMatched, disarm: false } as const;
  if (!input.armed) return nothing;
  if (input.check === "unmatched") return { ...nothing, lastMatched: false };
  if (input.check === "failed" || input.check === "skipped") return nothing;

  const matched = input.check === "matched";
  const edge = matched && (input.when === "cron" || input.when === "every") && input.fire !== "every";
  if (edge && input.lastMatched === true) return nothing;

  const state = {
    lastMatched: matched ? true : input.lastMatched,
    disarm: input.once === true || input.when === "at",
  };
  if (input.queue === "permanent") {
    return { ...state, action: "nothing", failure: "permanent_refusal" };
  }
  // A capacity refusal retains a new wake. A later occurrence joins any wake already retained.
  if (input.wake !== "idle") return { ...state, action: "fold" };
  return { ...state, action: input.queue === "capacity" ? "hold" : "fire" };
}
