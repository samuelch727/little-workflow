import type { HarnessTrigger, JsonObject } from "../types.js";
import type { TriggerRunRecord } from "../triggers/contract.js";

const TRIGGER_METADATA_KEYS = [
  ["kind", "triggerKind"],
  ["source", "triggerSource"],
  ["from", "triggerFrom"],
  ["label", "triggerLabel"],
] as const;

/**
 * A turn's trigger as `harness.session.started` metadata, including any check summary. A trigger without a `kind` is left out rather than failing the turn it only describes.
 */
export function triggerMetadata(trigger: HarnessTrigger | undefined, check?: TriggerRunRecord): JsonObject | undefined {
  if (trigger === undefined || typeof trigger.kind !== "string" || trigger.kind.length === 0) return undefined;
  const metadata: JsonObject = {};
  for (const [field, key] of TRIGGER_METADATA_KEYS) {
    const value = trigger[field];
    if (typeof value === "string" && value.length > 0) metadata[key] = value;
  }
  if (trigger.kind === "trigger" && trigger.eventId) metadata.triggerEventId = trigger.eventId;
  if (trigger.kind === "trigger" && check !== undefined) {
    metadata.triggerRun = {
      at: check.at, ms: check.ms, status: check.status, fired: check.fired, callCount: check.calls.length,
      ...(check.result === undefined ? {} : { fire: check.result.fire }),
      ...(check.error === undefined ? {} : { reason: check.error.reason }),
    };
  }
  return metadata;
}
