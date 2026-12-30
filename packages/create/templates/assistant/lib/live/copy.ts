import type { LiveKind, Names } from "./kinds.ts";
import type { Joined, Sent } from "./room.ts";

type Step<State> = { before: State; after: State };

/** How many steps can be taken back. */
const most = 200;

/**
 * One person's copy of a document that others change too. Their own changes show at once and go to the room one after the
 * other. What comes from the room is joined with what the room doesn't have yet.
 */
export class LiveCopy<State = unknown> {
  readonly page: string;
  readonly kind: LiveKind<State>;
  /** The room's version that this copy has, and the document at that version. */
  at: number;
  private view: State;
  /** The room's versions that are not in the file yet, and the last one that is. */
  private seen = new Map<number, State>();
  /** What is on its way. `shown` is the room's version with that in it. */
  private sent?: { message: Sent; base: State; state: State };
  private shown: State;
  /** Ids in `shown` that differ from the ones that were sent. */
  private names: Names = new Map();
  /** What the person sees. */
  current: State;
  private number = 0;
  private joins = 0;
  private undone: Step<State>[] = [];
  private done: Step<State>[] = [];

  constructor(kind: LiveKind<State>, page: string, at: number, state: State) {
    this.kind = kind;
    this.page = page;
    this.at = at;
    this.view = this.shown = this.current = state;
    this.seen.set(at, state);
  }

  /** The file has everything up to this version of the room. */
  saved(at: number) { for (const each of this.seen.keys()) if (each < at) this.seen.delete(each); }
  /** What this tab has, on top of what the app has after it started again. */
  on(now: State, version: string): State {
    const { kind, current } = this, [saved = this.view] = this.seen.values();
    return kind.again?.(saved, current, now) ?? kind.align(now, current, version);
  }

  /**
   * The person changed something. `again` when it belongs to the change before it, as the letters of one word do, and
   * `alone` when the editor takes back changes by itself.
   */
  change(state: State, step?: "again" | "alone") {
    if (state === this.current) return;
    const last = this.done.at(-1);
    if (step === "alone") { this.current = state; return; }
    if (step && last) {
      // Somebody else wrote in between. That stays when this step is taken back.
      if (last.after !== this.current) last.before = this.kind.merge(last.after, this.current, last.before, `${this.page}.u${++this.joins}`);
      last.after = state;
    } else if (this.done.push({ before: this.current, after: state }) > most) this.done.shift();
    this.undone = [];
    this.current = state;
  }

  /** The next message for the room, once the one before it came back. */
  send(): Sent | undefined {
    if (this.sent || this.current === this.shown) return;
    const change = this.kind.difference(this.view, this.current);
    if (change === undefined) { this.shown = this.current = this.view; return; }
    const message = { page: this.page, number: ++this.number, at: this.at, change };
    this.sent = { message, base: this.view, state: this.current };
    this.shown = this.current;
    return message;
  }

  /** The message that has no answer yet, to send it again after the line was cut. */
  get open() { return this.sent?.message; }
  get waiting() { return !!this.sent || this.current !== this.shown; }

  /** Something came from the room, in order. Gives whether the person sees something else now. */
  receive({ page, number, at, change }: Joined): boolean {
    const { kind, sent, current } = this, mine = sent !== undefined && page === this.page && number === sent.message.number;
    if (at < this.at || at === this.at && !(mine && change === undefined)) return false;
    if (at > this.at + 1) throw new Error("A change is missing.");
    const changed = current !== this.shown;
    this.at = at;
    if (change !== undefined) this.view = kind.changed(this.view, change);
    this.seen.set(at, this.view);
    let shown = this.view;
    if (mine) this.sent = undefined;
    else if (sent) {
      // The room will join them in the same way, and so gives the same ids.
      const names: Names = new Map();
      shown = kind.merge(sent.base, sent.state, this.view, `${this.page}.${sent.message.number}`, names);
      this.rename(between(this.names, names));
      this.names = names;
    }
    if (!this.sent) this.names = new Map();
    if (changed) {
      const names: Names = new Map(), joined = kind.merge(this.shown, this.current, shown, `${this.page}.j${++this.joins}`, names);
      this.rename(names);
      this.current = joined;
    } else this.current = shown;
    this.shown = shown;
    return this.current !== current;
  }
  private rename(names: Names) {
    if (!names.size || !this.kind.renamed) return;
    const steps = [...this.done, ...this.undone];
    const [shown, current, ...states] = this.kind.renamed([this.shown, this.current, ...steps.flatMap(({ before, after }) => [before, after])], names);
    this.shown = shown!; this.current = current!;
    steps.forEach((step, at) => { step.before = states[2 * at]!; step.after = states[2 * at + 1]!; });
  }

  get canUndo() { return this.done.length > 0; }
  get canRedo() { return this.undone.length > 0; }
  /** Takes back this person's last change and leaves what the others did. */
  undo() { return this.take(this.done, this.undone); }
  redo() { return this.take(this.undone, this.done); }
  private take(from: Step<State>[], to: Step<State>[]) {
    const step = from.pop();
    if (!step) return false;
    const before = this.current;
    this.current = before === step.after ? step.before : this.kind.merge(step.after, before, step.before, `${this.page}.u${++this.joins}`);
    to.push({ before, after: this.current });
    return this.current !== before;
  }
}

/** From the ids of one merge to the ids that the next one gave to the same things. */
function between(before: Names, now: Names): Names {
  const names: Names = new Map();
  for (const part of new Set([...before.keys(), ...now.keys()])) {
    const [was, is] = [before.get(part), now.get(part)], changed = [...new Set([...was?.keys() ?? [], ...is?.keys() ?? []])].flatMap((id): [string, string][] => {
      const [from, to] = [was?.get(id) ?? id, is?.get(id) ?? id];
      return from === to ? [] : [[from, to]];
    });
    if (changed.length) names.set(part, new Map(changed));
  }
  return names;
}
