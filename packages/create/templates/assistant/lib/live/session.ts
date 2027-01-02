import { anyId, line, thisPage } from "../line.ts";
import type { DocumentEvent, Here } from "../rooms.ts";
import { LiveCopy } from "./copy.ts";
import type { LiveKind } from "./kinds.ts";
import type { Joined, Sent } from "./room.ts";

/** What the page around an editor shows. The object is a new one after each change. */
export type LiveStatus = {
  /** `away` while the app does not answer. What the person writes then is kept and sent later. */
  state: "opening" | "ready" | "away" | "gone";
  mayChange: boolean;
  /** Everything is in the file. */
  saved: boolean;
  problem?: string;
  /** Everybody who has it open but this tab. */
  others: Here[];
  /** The assistant changed something a moment ago. */
  assistant: boolean;
};
type Opened = { room: string; at: number; version: number; savedAt: number; people: Here[]; mayChange: boolean; start?: { at: number; change?: unknown }; missed?: Joined[] };

/** Letters go together, and not one by one. */
const pause = 150;

/** What an editor needs from a document. It is an open one, or an earlier version that only stands there. */
export type Editable<State = unknown> = Pick<LiveDocument<State>, "id" | "kind" | "file" | "state" | "onChange" | "change" | "undo" | "redo" | "canUndo" | "canRedo" | "point">;
export async function stillDocument<State>(id: string, kind: LiveKind<State>, file: Uint8Array): Promise<Editable<State>> {
  return { id, kind, file, state: await kind.read(file), onChange: () => () => {}, change() {}, undo: () => false, redo: () => false, canUndo: false, canRedo: false, point() {} };
}

/**
 * A document that is open in this tab. An editor gives it what the person changes, and hears from it what the others do.
 * It keeps on through a lost connection, and through a restart of the app.
 */
export class LiveDocument<State = unknown> {
  readonly id: string;
  readonly kind: LiveKind<State>;
  /** The file that the editor opens, and then the document as it is now. */
  file?: Uint8Array;
  #copy?: LiveCopy<State>;
  #room?: string;
  #savedAt = 0;
  #status: LiveStatus = { state: "opening", mayChange: false, saved: true, others: [], assistant: false };
  #watchers = new Set<() => void>();
  #changes = new Set<(state: State, assistant: boolean) => void>();
  #waiting: DocumentEvent[] = [];
  #timer?: ReturnType<typeof setTimeout>;
  #assistantTimer?: ReturnType<typeof setTimeout>;
  #end: () => void;
  #closed = false;

  constructor(id: string, kind: LiveKind<State>) {
    this.id = id;
    this.kind = kind;
    this.#end = line.listen({ open: () => void this.#open(), lost: () => { this.#send(); if (this.#status.state === "ready") this.#set({ state: "away" }); }, hear: event => { if (event.document === id) this.#hear(event); } });
  }
  /** The person goes somewhere else. What they wrote last is still sent. */
  close() {
    this.#changes.clear();
    this.#watchers.clear();
    const end = () => {
      if (this.#closed) return;
      this.#closed = true;
      this.#end();
      clearTimeout(this.#timer);
      clearTimeout(this.#assistantTimer);
      if (!this.#room) return;
      void this.#post({ do: "leave", visit: this.#visit }).catch(() => {});
    };
    if (!this.#copy?.waiting || this.#status.state !== "ready") return end();
    this.#send();
    this.#watchers.add(() => { if (!this.#copy!.waiting) end(); });
    setTimeout(end, 5000);
  }
  /** There is something that the app does not have yet. */
  get isWaiting() { return this.#copy?.waiting ?? false; }

  watch = (watcher: () => void) => { this.#watchers.add(watcher); return () => void this.#watchers.delete(watcher); };
  status = () => this.#status;
  #set(change: Partial<LiveStatus>) {
    this.#status = { ...this.#status, ...change };
    for (const watcher of this.#watchers) watcher();
  }

  /** The document as this person sees it. */
  get state() { return this.#copy!.current; }
  /** Calls back when the document is another one through something that did not come from the editor. */
  onChange(changed: (state: State, assistant: boolean) => void) { this.#changes.add(changed); return () => void this.#changes.delete(changed); }
  #changed(assistant = false) { for (const each of this.#changes) each(this.state, assistant); }

  /** The person changed something in the editor. `again` when it goes on with the change before it, `alone` when the editor has its own undo. */
  change(state: State, step?: "again" | "alone") {
    if (!this.#copy || state === this.#copy.current) return;
    this.#copy.change(state, step);
    this.#set({ saved: false });
    this.#sendSoon();
  }
  get canUndo() { return this.#copy?.canUndo ?? false; }
  get canRedo() { return this.#copy?.canRedo ?? false; }
  undo() { return this.#step(copy => copy.undo()); }
  redo() { return this.#step(copy => copy.redo()); }
  #step(step: (copy: LiveCopy<State>) => boolean) {
    if (!this.#copy || !step(this.#copy)) return false;
    this.#set({ saved: false });
    this.#changed();
    this.#sendSoon();
    return true;
  }

  /** Where the person is, for the others to see. A change takes it along, so that it fits the text that the others have. */
  point(cursor: unknown) {
    this.#cursor = cursor;
    this.#pointing ??= setTimeout(() => { this.#pointing = undefined; if (this.#room && this.#status.state === "ready" && this.#status.others.length && !this.#copy?.waiting) void this.#post({ do: "point", room: this.#room, cursor: this.#cursor }).catch(() => {}); }, 100);
  }
  #cursor: unknown;
  #pointing?: ReturnType<typeof setTimeout>;

  #sendSoon() { this.#timer ??= setTimeout(() => { this.#timer = undefined; this.#send(); }, pause); }
  #send(again = false) {
    if (this.#status.state !== "ready" || !this.#copy) return;
    const message = again ? this.#copy.open : this.#copy.send();
    if (message) void this.#deliver(message);
  }
  async #deliver(message: Sent) {
    try {
      const { page: copy, ...sent } = message;
      await this.#post({ do: "change", room: this.#room, copy, ...sent, ...this.#cursor !== undefined && { cursor: this.#cursor } });
    } catch (error) {
      if (this.#closed || this.#copy?.open !== message) return;
      const { status, message: words } = error as Failure;
      if (status === 403 || status === 404) this.#set({ mayChange: false, problem: words });
      else if (status === 409) void this.#open();
      else if (status === 400 || status === 413) this.#set({ problem: words });
      else setTimeout(() => { if (this.#copy?.open === message) this.#send(true); }, 2000);
    }
  }

  async #post<Answer>(body: object): Promise<Answer> {
    const response = await fetch(`/api/documents/${this.id}/live`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ page: thisPage, ...body }), keepalive: "do" in body && body.do === "leave" });
    const answer = await response.json().catch(() => null) as Answer & { message?: string };
    if (!response.ok) throw new Failure(response.status, answer?.message ?? "Something went wrong. Try again.");
    return answer;
  }

  #opening = false;
  async #open() {
    if (this.#opening || this.#closed || this.#status.state === "gone") return;
    this.#opening = true;
    this.#waiting = [];
    try {
      const copy = this.#copy, opened = await this.#post<Opened>({ do: "open", visit: this.#visit, ...copy && this.#room && { room: this.#room, at: copy.at } });
      if (this.#closed) return;
      if (opened.missed && copy) for (const joined of opened.missed) this.#join(joined);
      else await this.#begin(opened);
      this.#room = opened.room;
      this.#savedAt = opened.savedAt;
      this.#copy!.saved(opened.savedAt);
      this.#opening = false;
      this.#set({ state: "ready", mayChange: opened.mayChange, others: opened.people.filter(({ page }) => page !== thisPage), saved: this.#isSaved(), problem: undefined });
      for (const event of this.#waiting.splice(0)) this.#hear(event);
      if (this.#copy!.open) this.#send(true); else this.#send();
      if (this.#cursor !== undefined) this.point(this.#cursor);
    } catch (error) {
      this.#opening = false;
      if (this.#closed) return;
      const { status, message } = error as Failure;
      if (status === 404) this.#set({ state: "gone", problem: message });
      else { this.#set({ state: this.#copy ? "away" : "opening", problem: status ? message : undefined }); setTimeout(() => { if (line.isOpen) void this.#open(); }, 2000); }
    }
  }
  /** Takes the document as the app has it. What this tab has and the app doesn't is put on top of it. */
  async #begin({ room, start }: Opened) {
    const response = await fetch(`/api/documents/${this.id}/live?room=${encodeURIComponent(room)}`);
    if (!response.ok) throw new Failure(response.status, "The document could not be opened.");
    const file = new Uint8Array(await response.arrayBuffer()), first = await this.kind.read(file), { at, change } = start!;
    const now = change === undefined ? first : this.kind.changed(first, change), before = this.#copy;
    this.file = file;
    // Each time under another name, because the app counts what each one sent.
    const name = `${thisPage.slice(0, 12)}${(this.#times++).toString(36)}`;
    const copy = this.#copy = new LiveCopy<State>(this.kind, name, at, now);
    if (before?.waiting) copy.change(before.on(now, `${name}.0`));
    if (before) this.#changed();
  }
  #times = 0;
  readonly #visit = anyId();

  #hear({ room, event }: DocumentEvent) {
    if (this.#opening || !this.#room) { this.#waiting.push({ kind: "document", document: this.id, room, event }); return; }
    if (event.type === "gone") return this.#set({ state: "gone", problem: undefined });
    if (room !== this.#room) return;
    if (event.type === "again") return void this.#open();
    if (event.type === "change") this.#join(event.joined, event.assistant);
    else if (event.type === "people") this.#set({ others: event.people.filter(({ page }) => page !== thisPage) });
    else if (event.type === "cursor") this.#set({ others: this.#status.others.map(each => each.page === event.page ? { ...each, cursor: event.cursor } : each) });
    else if (event.type === "saved") { this.#savedAt = event.at; this.#copy!.saved(event.at); this.#set({ saved: this.#isSaved(), problem: undefined }); }
    else this.#set({ problem: event.message });
  }
  #isSaved = () => !this.#copy!.waiting && this.#copy!.at <= this.#savedAt;
  #join(joined: Joined, assistant = false) {
    let changed: boolean;
    try { changed = this.#copy!.receive(joined); } catch { this.#room = undefined; void this.#open(); return; }
    if (assistant) {
      clearTimeout(this.#assistantTimer);
      this.#assistantTimer = setTimeout(() => this.#set({ assistant: false }), 3000);
    }
    this.#set({ saved: this.#isSaved(), ...assistant && { assistant } });
    if (changed) this.#changed(assistant);
    this.#send();
  }
}

class Failure extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
