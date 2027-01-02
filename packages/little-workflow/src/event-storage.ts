import type { EventEnvelope, RunId } from "./world.js";

/** Persistence only. Append ordering, validation and freezing stay in world.ts. */
export interface EventStorage {
  findByIdempotency(runId: RunId, key: string): Promise<EventEnvelope | undefined>;
  /** `known` is the sequence of an event that is there, so that only the ones after it need a look. */
  maxSequence(runId: RunId, known?: number): Promise<number>;
  insert(event: EventEnvelope): Promise<void>;
  /** In order. `after` leaves out the events up to that sequence. */
  list(runId: RunId, after?: number): Promise<readonly EventEnvelope[]>;
  listRunIds(): Promise<readonly string[]>;
  deleteAfter(runId: RunId, sequence: number): Promise<void>;
}
