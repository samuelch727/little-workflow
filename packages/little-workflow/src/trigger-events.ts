import { AsyncLocalStorage } from "node:async_hooks";
import type { HarnessWorkflowRunContext } from "@little-stack/harness";

type Publisher = NonNullable<HarnessWorkflowRunContext["emitTriggerEvent"]>;
type Data = Parameters<Publisher>[1];
const publisher = new AsyncLocalStorage<Publisher | undefined>();
const stepEmitter = new AsyncLocalStorage<((name: string, data: Data) => Promise<void>) | undefined>();

export function withWorkflowTriggerEvents<T>(send: Publisher | undefined, run: () => T): T {
  return publisher.run(send, run);
}

export function withWorkflowTriggerStep<T>(runId: string, stepPath: string, run: () => T): T {
  const send = publisher.getStore();
  let sequence = 0;
  return stepEmitter.run(send === undefined ? undefined : (name, data) =>
    send(name, data, JSON.stringify([runId, stepPath, ++sequence])), run);
}

/** Emit from a live Harness-owned workflow step using its verified owner and cause. */
export async function emit(name: string, data: Data): Promise<void> {
  const send = stepEmitter.getStore();
  if (!send) throw new Error("Trigger event delivery is unavailable for this workflow step.");
  await send(name, data);
}
