import { randomBytes } from "node:crypto";
import { kindOfRoom, liveKind, type LiveKind } from "./live/kinds.ts";
import type { PdfState } from "./live/pdf.ts";
import { Room, type Joined, type Sent } from "./live/room.ts";
import { tellPage } from "./group-live.ts";
import { oneByOne } from "./one-by-one.ts";
import { mayOpenNow, type Viewer } from "./page-access.ts";
import { document } from "./schema.ts";

// The documents that people have open right now. What they change is joined here, in memory, and saved a moment later.
// All of it is on one server, as the database is.

/** Somebody who has a document open. The assistant is one of them while it changes something. */
export type Here = { page: string; person: string; name: string; cursor?: unknown };
export type RoomEvent =
  | { type: "change"; joined: Joined; assistant?: boolean }
  | { type: "people"; people: Here[] }
  | { type: "cursor"; page: string; cursor: unknown }
  | { type: "saved"; version: number; at: number }
  | { type: "failed"; message: string }
  | { type: "gone" }
  /** The room has ended, and the page opens the document again. */
  | { type: "again" };
export type DocumentEvent = { kind: "document"; document: string; room: string; event: RoomEvent };

/** Where a room gets its file from, and where it goes. `again` is true when it can take the place of what the room saved before. */
type Store = { load(): Promise<{ name: string; data: Uint8Array; version: number }>; save(person: Viewer, data: Uint8Array, from: number, again: boolean): Promise<number> };
/** Makes another file out of one. `live` does it to a document that is open, where that is better than to compare the files. */
export type Rewrite = ((data: Uint8Array) => Uint8Array | Promise<Uint8Array>) & { live?(state: unknown, version: string): unknown };
/** A page that leaves and comes back starts a new visit, so a goodbye that comes late does not end it. */
type Guest = Here & { visit: string };
/** Two people can say that their pages have the same id. */
const guestOf = (person: string, page: string) => `${person} ${page}`;

/** A change is saved after it was quiet for a moment, or after a while when it never is. */
const quiet = 1500, longest = 10_000, stays = 30_000;

/** The marks on a PDF are written into it by a program that only the server has. */
const fileOf = async (kind: LiveKind, state: unknown) => kind.name === "pdf" ? (await import("./office/pdf-marks.ts")).markedPdf(state as PdfState) : kind.write(state);

export class OpenRoom {
  readonly id: string;
  readonly key = randomBytes(6).toString("base64url");
  readonly first: Uint8Array;
  readonly room: Room;
  private version: number;
  private store: Store;
  private guests = new Map<string, Guest>();
  private savedAt = 0;
  private savedHere = false;
  private changedBy?: Viewer;
  private dirtySince?: number;
  private timer?: NodeJS.Timeout;
  private saving: Promise<void> = Promise.resolve();
  /** How many change the file from outside right now. */
  private busy = 0;
  /** How many write it into the file store right now. */
  private writing = 0;
  closed = false;

  constructor(id: string, room: Room, first: Uint8Array, version: number, store: Store) {
    this.id = id; this.room = room; this.first = first; this.version = version; this.store = store;
    this.closeLater();
  }

  /** `key` is an older room that the page was in. When it is this one, only what the page missed is sent. */
  join({ id: person, name }: Viewer & { name: string }, page: string, { visit, key, at }: { visit: string; key?: string; at?: number }) {
    clearTimeout(this.leaving);
    this.guests.set(guestOf(person, page), { page, person, name, visit });
    this.tellPeople();
    const missed = key === this.key && at !== undefined ? this.room.since(at) : undefined;
    return { room: this.key, savedAt: this.savedAt, version: this.version, people: this.people(), ...missed ? { missed } : { start: this.room.start() } };
  }
  leave(person: string, page: string, visit?: string) {
    const guest = this.guests.get(guestOf(person, page));
    if (!guest || visit !== undefined && guest.visit !== visit) return;
    this.guests.delete(guestOf(person, page));
    this.tellPeople();
    if (!this.guests.size) this.closeLater();
  }
  private leaving?: NodeJS.Timeout;
  private closeLater() {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => void this.close(), stays);
    this.leaving.unref();
  }
  async close() {
    await this.saveNow().catch(() => {});
    if (this.guests.size || this.busy) return;
    this.closed = true;
    rooms.delete(this.id);
  }

  point(person: string, page: string, cursor: unknown) {
    const guest = this.guests.get(guestOf(person, page));
    if (!guest) return;
    guest.cursor = cursor;
    this.tell({ type: "cursor", page, cursor }, guest);
  }

  receive(viewer: Viewer, sent: Sent): boolean {
    const joined = this.room.receive(sent);
    if (joined === "behind") return false;
    this.changed(viewer, joined);
    return true;
  }
  /** Somebody outside changes the file as it is now, for example the assistant. It is saved at once, as a version of its own. `may` throws when they can't change it any more. False when the room has closed. */
  async put(make: Rewrite, save: (data: Uint8Array, from: number) => Promise<number>, may: () => void, assistant = false) {
    if (this.closed) return false;
    this.busy++;
    try {
      const { kind, head } = this.room;
      const next = make.live?.(head, `${assistant ? "assistant" : "app"}.${this.room.at}`) ?? await kind.read(await make(await fileOf(kind, head)));
      await this.saveNow();
      if (this.closed) return false;
      may();
      const joined = this.room.put(assistant ? "assistant" : "app", head, next);
      if (joined) this.tell({ type: "change", joined, assistant });
      await this.write(async data => { this.version = await save(data, this.version); this.savedHere = false; });
      return true;
    } finally { if (!--this.busy && !this.guests.size && !this.closed) this.closeLater(); }
  }

  private changed(viewer: Viewer, joined: Joined) {
    this.tell({ type: "change", joined });
    if (joined.change === undefined) return;
    this.changedBy = viewer;
    this.dirtySince ??= Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.saveNow().catch(() => {}), Math.max(0, Math.min(quiet, this.dirtySince + longest - Date.now())));
  }
  /** Saves what is not saved yet. */
  async saveNow() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const by = this.changedBy;
    if (!by || this.room.at === this.savedAt) return this.saving;
    await this.write(async data => { this.version = await this.store.save(by, data, this.version, this.savedHere); this.savedHere = true; });
  }
  /** Everything is in the file. */
  get isSaved() { return !this.writing && this.room.at === this.savedAt; }
  private write(save: (data: Uint8Array) => Promise<void>) {
    this.writing++;
    return this.saving = this.saving.catch(() => {}).then(async () => {
      const { at, head, kind } = this.room;
      this.dirtySince = undefined;
      try {
        const data = await fileOf(kind, head);
        await save(kind.name === "sheet" ? (await import("./office/calculate.ts")).calculated(data) : data);
        this.savedAt = at;
        this.tell({ type: "saved", version: this.version, at });
      } catch (error) {
        this.timer ??= setTimeout(() => void this.saveNow().catch(() => {}), longest);
        this.tell({ type: "failed", message: error instanceof Error ? error.message : "It could not be saved." });
        throw error;
      } finally { this.writing--; }
    });
  }

  private people = (): Here[] => [...this.guests.values()].map(({ page, person, name, cursor }) => ({ page, person, name, cursor }));
  private tellPeople() { this.tell({ type: "people", people: this.people() }); }
  tell(event: RoomEvent, but?: Guest) { for (const guest of this.guests.values()) if (guest !== but) this.tellOne(guest, event); }
  private tellOne({ person, page }: Guest, event: RoomEvent) { tellPage(person, page, { kind: "document", document: this.id, room: this.key, event }); }
  /** Whoever can't open it any more leaves. */
  check() {
    const out = [...this.guests].filter(([, { person }]) => !mayOpenNow(person, document, this.id));
    for (const [key, guest] of out) { this.tellOne(guest, { type: "gone" }); this.guests.delete(key); }
    if (!out.length) return;
    this.tellPeople();
    if (!this.guests.size) this.closeLater();
  }
  /** The next room begins with the file as it is now. This one still has what people took out of it since it began. */
  startAnew() { this.end({ type: "again" }); }
  forget() { this.end({ type: "gone" }); }
  private end(event: RoomEvent) {
    if (this.closed) return;
    this.tell(event);
    clearTimeout(this.timer); clearTimeout(this.leaving);
    this.closed = true;
    this.changedBy = undefined;
    this.guests.clear();
    rooms.delete(this.id);
  }
}

/** Next.js loads this file more than once, so the rooms are kept outside it. */
const rooms: Map<string, Promise<OpenRoom>> = (globalThis as { documentRooms?: Map<string, Promise<OpenRoom>> }).documentRooms ??= new Map();
/** Somebody who opens a document waits until it is saved, or both would go on from the same version. */
const inOrder = oneByOne("documentFiles");
/** Changes a file that nobody has open. False when somebody has: then it has to go through the room. */
export const whileClosed = (id: string, work: () => Promise<unknown>) => inOrder(id, async () => { if (rooms.has(id)) return false; await work(); return true; });

export function openRoom(id: string, store: Store): Promise<OpenRoom> {
  let room = rooms.get(id);
  if (!room) {
    room = (async () => {
      const { name, data, version } = await inOrder(id, store.load), kind = await liveKind(kindOfRoom(name)!);
      return new OpenRoom(id, new Room(kind, await kind.read(data)), data, version, store);
    })();
    rooms.set(id, room);
    room.catch(() => rooms.delete(id));
  }
  return room;
}
/** The room of a document, when somebody has it open. */
export const roomOf = (id: string): Promise<OpenRoom | undefined> => rooms.get(id)?.catch(() => undefined) ?? Promise.resolve(undefined);
/** A tab was closed or went to sleep. */
export function leaveRooms(person: string, page: string) { for (const room of rooms.values()) room.then((room: OpenRoom) => room.leave(person, page), () => {}); }
/** After somebody was blocked or went to another team. */
export function checkRooms() { for (const room of rooms.values()) room.then((room: OpenRoom) => room.check(), () => {}); }
