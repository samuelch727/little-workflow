import { fileOf, findDocument, saveTogether } from "./documents.ts";
import { hasPage } from "./group-live.ts";
import { checkChange } from "./live/checks.ts";
import { kindOfRoom } from "./live/kinds.ts";
import type { Sent } from "./live/room.ts";
import { mayOpenNow } from "./page-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { openRoom, roomOf } from "./rooms.ts";
import { document } from "./schema.ts";

// Several people work on the same document at the same time. Whatever somebody sends here is checked first.

const gone = () => new Refused(404, "This document is not here any more, or it is not shared with you.");
function mayOpen(person: Person, id: string) {
  const found = findDocument(person, id);
  if (!found) throw gone();
  return found;
}

/** A page opens a document. It already has the line open through which it hears of changes. `room` and `at` are what it had before. */
export async function join(person: Person, id: string, { page, visit, room: key, at }: { page: string; visit: string; room?: string; at?: number }) {
  const { name, mayChange } = mayOpen(person, id);
  if (!kindOfRoom(name)) throw new Refused(400, "This kind of file has one person at a time.");
  const room = await openRoom(id, {
    async load() { const { document, data } = await fileOf(person, id); return { name: document.name, data, version: document.version }; },
    save: (by, data, from, again) => saveTogether(by, id, data, { from, again }),
  });
  // Asked last, because a page may leave while its document is opened, and its owner may share it with fewer people.
  if (!hasPage(person.id, page)) throw new Refused(409, "This page does not listen yet.");
  if (!mayOpenNow(person.id, document, id)) throw gone();
  if (room.closed) throw new Refused(409, "This page has to open the document again.");
  return { ...room.join({ id: person.id, team: person.team, name: person.name }, page, { visit, key, at }), mayChange };
}

async function roomWith(person: Person, id: string, key: string) {
  const room = await roomOf(id), found = mayOpen(person, id);
  if (room?.key !== key) throw new Refused(409, "This page has to open the document again.");
  return { room, found };
}

/** The file that a room began with. All its changes are changes to that. */
export const firstFile = async (person: Person, id: string, key: string) => (await roomWith(person, id, key)).room.first;

/** The page may have gone to sleep since it sent this, so it doesn't have to be in the room any more. */
export async function change(person: Person, id: string, key: string, page: string, sent: Sent, cursor?: unknown) {
  const { room, found: { mayChange, owner } } = await roomWith(person, id, key);
  if (!mayChange) throw new Refused(403, `Only ${owner.name} can change this.`);
  // Nobody can send something in the name of another page.
  if (!sent.page.startsWith(page.slice(0, 12))) throw new Refused(400, "This is not a change of a document.");
  checkChange(room.room.kind.name, sent.change);
  if (!room.receive({ id: person.id, team: person.team }, sent)) throw new Refused(409, "This page has to open the document again.");
  if (cursor !== undefined && hasPage(person.id, page)) room.point(person.id, page, cursor);
}
export async function point(person: Person, id: string, key: string, page: string, cursor: unknown) {
  const { room } = await roomWith(person, id, key);
  if (hasPage(person.id, page)) room.point(person.id, page, cursor);
}
export async function leave(person: Person, id: string, { page, visit }: { page: string; visit: string }) { if (hasPage(person.id, page)) (await roomOf(id))?.leave(person.id, page, visit); }
