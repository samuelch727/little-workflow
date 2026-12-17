import type { TriggerEvent } from "./contract.js";

/** References are scoped to an agent, a book and a trigger id by the caller. */
export function triggerCausedEvent(triggerRef: string, cause: TriggerEvent["cause"]): boolean {
  return cause.includes(triggerRef);
}
