import type { DocumentEvent } from "./rooms.ts";

/** Browsers have `crypto.randomUUID` only with https, and this app also runs without. */
export const anyId = () => Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 8)).join("");
/** What this tab calls itself, so the app can tell something to it alone. */
export const thisPage = anyId();

type Listener = { hear(event: DocumentEvent): void; open(): void; lost(): void };

/** The one request that stays open, `api/groups/live`, as the open documents see it. `Groups` reads it and tells them. */
class Line {
  isOpen = false;
  #listeners = new Set<Listener>();
  listen(listener: Listener) {
    this.#listeners.add(listener);
    if (this.isOpen) listener.open();
    return () => void this.#listeners.delete(listener);
  }
  open() { if (this.isOpen) return; this.isOpen = true; for (const each of this.#listeners) each.open(); }
  lost() { if (!this.isOpen) return; this.isOpen = false; for (const each of this.#listeners) each.lost(); }
  hear(event: DocumentEvent) { for (const each of this.#listeners) each.hear(event); }
}
export const line = new Line();
