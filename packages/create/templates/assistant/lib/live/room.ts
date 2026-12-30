import type { LiveKind } from "./kinds.ts";

// One document that people have open. The room puts what they send in an order and joins it, so all of them end with the same.

/** One person's change, made to the document as it was at `at`. `page` is one open tab and `number` counts what it sent. */
export type Sent = { page: string; number: number; at: number; change: unknown };
/** The same change as the room put it in, which made version `at`. Without a `change` it changed nothing any more, and there is no new version. */
export type Joined = { page: string; number: number; at: number; change?: unknown };

/** How far behind somebody can be and still send a change. */
const kept = 500;

export class Room {
  at = 0;
  readonly kind: LiveKind;
  readonly first: unknown;
  head: unknown;
  private states = new Map<number, unknown>();
  private log: Joined[] = [];
  private received = new Map<string, number>();

  constructor(kind: LiveKind, first: unknown) {
    this.kind = kind;
    this.first = this.head = first;
    this.states.set(0, first);
  }

  /** What everybody gets, the sender too. `behind` asks for a fresh start. */
  receive({ page, number, at, change }: Sent): Joined | "behind" {
    // It was here before, but the answer got lost.
    if (number <= (this.received.get(page) ?? 0)) return { page, number, at: this.at };
    const base = this.states.get(at);
    if (base === undefined) return "behind";
    const { kind, head } = this;
    const mine = kind.changed(base, change), joined = kind.merge(base, mine, head, `${page}.${number}`), difference = kind.difference(head, joined);
    this.received.set(page, number);
    return difference === undefined ? { page, number, at: this.at } : this.add({ page, number, at: this.at + 1, change: difference }, joined);
  }

  /** A change that somebody made outside the room to what it was at `base`, for example the assistant. */
  put(page: string, base: unknown, next: unknown): Joined | undefined {
    const { kind, head } = this, number = (this.received.get(page) ?? 0) + 1, version = `${page}.${number}`;
    const joined = kind.merge(base, kind.align(base, next, version), head, version), change = kind.difference(head, joined);
    if (change === undefined) return;
    this.received.set(page, number);
    return this.add({ page, number, at: this.at + 1, change }, joined);
  }

  private add(joined: Joined, state: unknown) {
    this.at = joined.at;
    this.head = state;
    this.states.set(this.at, state);
    this.states.delete(this.at - kept);
    this.log.push(joined);
    if (this.log.length > kept) this.log.shift();
    return joined;
  }

  /** What somebody missed who was away for a moment. */
  since(at: number): Joined[] | undefined {
    if (at === this.at) return [];
    return at < this.at && at >= this.at - this.log.length ? this.log.slice(at - this.at) : undefined;
  }

  /** From the file that the room began with to now, for somebody who comes in. */
  start(): { at: number; change?: unknown } {
    const change = this.kind.difference(this.first, this.head);
    return { at: this.at, ...change !== undefined && { change } };
  }
}
