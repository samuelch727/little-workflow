import type { ModelMessage, PrepareStepFunction } from "ai";

/**
 * Messages that arrive while a turn runs. Before each model step the turn takes what has arrived
 * and the model reads it as the person's words, after what it had already seen.
 */
type InboxEntry = string | { readonly messageId: string; readonly text: string; readonly at?: number };
type InboxStep = { readonly stepNumber: number; readonly at: number };
/** A message put in front of a model step, as the turn's journal keeps it. */
export type SavedArrival = {
  readonly step: number;
  readonly at: number;
  readonly text: string;
  readonly messageId?: string;
  /** A note the harness wrote itself, such as a progress check's. */
  readonly automatic?: true;
};
export type HarnessInbox = {
  /** Returns new messages. Entries with a messageId may be returned again and are deduplicated by id. */
  take(context?: InboxStep): readonly InboxEntry[] | Promise<readonly InboxEntry[]>;
  /** Restore only already-claimed arrivals before a completed first-response replay probe. */
  replay?(context: InboxStep): readonly InboxEntry[] | Promise<readonly InboxEntry[]>;
  /** Required checkpoint after the model request is durable, before provider invocation. */
  modelRequested?(context: { readonly stepNumber: number; readonly occurrenceId: string }): void | Promise<void>;
  /** Required checkpoint after the actual model response is durable. */
  modelResponded?(context: { readonly stepNumber: number; readonly occurrenceId: string }): void | Promise<void>;
};

/**
 * Adds inbox arrivals to the first eligible model step. AI SDK carries that step's messages
 * forward. `withArrived` reconstructs the conversation from messages without inbox entries,
 * for a replay probe or a parked turn. Automatic notes share this placement without claiming
 * messages from the caller's inbox.
 */
export function inboxPrepareStep<T extends PrepareStepFunction<any>>(
  prepareStep: T,
  inbox: HarnessInbox | undefined,
  automatic?: (stepNumber: number) => string | undefined | Promise<string | undefined>,
  onArrival?: (stepNumber: number, text: string) => void,
): {
  readonly prepareStep: T;
  readonly withArrived: (messages: ModelMessage[]) => ModelMessage[];
  readonly restore: (step: InboxStep) => Promise<void>;
  /** What was put in front of one step. */
  readonly arrivals: (stepNumber: number) => readonly SavedArrival[];
  /**
   * Takes over what an earlier run of this turn put in front of its steps. The step it was cut off
   * at gets the same messages and the same automatic note again.
   */
  readonly takeOver: (saved: readonly SavedArrival[], cutOffAt: number | undefined) => void;
} {
  if (inbox === undefined && automatic === undefined) {
    return { prepareStep, withArrived: (messages) => messages, restore: async () => undefined, arrivals: () => [], takeOver: () => undefined };
  }
  const arrived: Array<SavedArrival & { readonly message: ModelMessage }> = [];
  const identified = new Set<string>();
  let nextArrival = 0;
  const placeArrivals = (messages: ModelMessage[], start: number) => {
    const out = [...messages];
    let nextPosition = 0;
    // Each position already accounts for earlier steps' arrivals. Entries claimed together
    // share a position, so insert each one after the preceding entry.
    for (const { at, message } of arrived.slice(start)) {
      const position = Math.min(Math.max(at, nextPosition), out.length);
      out.splice(position, 0, message);
      nextPosition = position + 1;
    }
    return out;
  };
  const put = (arrival: SavedArrival) => {
    arrived.push({ ...arrival, message: { role: "user", content: arrival.text } });
    if (arrival.automatic === undefined) onArrival?.(arrival.step, arrival.text);
  };
  const add = (entries: readonly InboxEntry[], step: InboxStep, automatic = false) => {
    for (const item of entries) {
      const text = typeof item === "string" ? item : item.text;
      if (typeof item !== "string") { if (identified.has(item.messageId)) continue; identified.add(item.messageId); }
      if (text.trim().length === 0) continue;
      put({
        step: step.stepNumber, at: typeof item === "string" ? step.at : item.at ?? step.at, text,
        ...(typeof item === "string" ? {} : { messageId: item.messageId }),
        ...(automatic ? { automatic: true } : {}),
      });
    }
  };
  const restore = async (step: InboxStep) => add(await inbox?.replay?.(step) ?? [], step);
  const wrapped = (async (event: Parameters<T>[0]) => {
    const stepNumber = event.stepNumber ?? 0;
    const note = await automatic?.(stepNumber);
    const result = await prepareStep(event);
    const step = { stepNumber, at: event.messages.length };
    add(await inbox?.take(step) ?? [], step);
    if (note !== undefined) add([note], step, true);
    if (nextArrival === arrived.length) return result;
    const messages = placeArrivals(result?.messages ?? event.messages, nextArrival);
    nextArrival = arrived.length;
    return { ...result, messages };
  }) as unknown as T;
  return {
    prepareStep: wrapped,
    withArrived: (messages) => placeArrivals(messages, 0),
    restore,
    arrivals: (stepNumber) => arrived.filter(({ step }) => step === stepNumber).map(({ message: _message, ...arrival }) => arrival),
    takeOver(saved, cutOffAt) {
      for (const arrival of saved) {
        if (arrival.messageId !== undefined) identified.add(arrival.messageId);
        put(arrival);
      }
      const live = arrived.findIndex(({ step }) => step === cutOffAt);
      nextArrival = live < 0 ? arrived.length : live;
    },
  };
}
