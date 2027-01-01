import type { Addition } from "@little-stack/littledb";
import { additions, ask, by, found, mayChange, one, partsFor, same, whoIn, type Parts } from "./additions.ts";
import { access, type Owner } from "./memory-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";

/** What somebody uses an app for, and what the assistant can't do there. It reads this beside the app's name. To LittleDB it is a rule about a server. */
export type AppNote = {
  id: string; owner: Owner; text: string; hidden: string[];
  /** Who wrote it, where others share it. */
  by?: string;
  /** Learned from the chats, and nobody has said yes to it yet. */
  waiting?: boolean;
  /** Whether this person may change it. */
  change: boolean;
};
export type NoteText = { text: string; hidden: string[] };

type Note = Exclude<Addition, { kind: "server" }> & { server: string };
export const isNote = (each: Addition): each is Note => each.kind === "rule" && each.server !== undefined;
const about = (app: string) => (each: Addition): each is Note => isNote(each) && each.server === app;

/** Every note about an app that this person may read, for everyone first. `wanted` is the team to show. */
export async function readNotes(person: Person, owner: Owner, id: string, wanted?: string): Promise<AppNote[]> {
  const { addition: { name } } = await one(person, owner, id);
  const { yours, team, assistants, company }: Parts<{ owner: Owner; notes: Promise<AppNote>[] }> = await partsFor(person, wanted, (whose, theirs, given, names) => ({
    owner: whose, notes: [...theirs, ...given].filter(about(name)).map(async ({ id, by, state }) => {
      const { addition, fixed } = await one(person, whose, id);
      if (addition.kind !== "rule") throw new Refused(404, "This is not here any more.");
      const { text, hide = [] } = addition;
      return {
        id, owner: whose, text, hidden: hide, change: !fixed && access(person, whose) === "forget",
        ...by && whose.kind !== "person" && names.has(by.person) && { by: names.get(by.person)! }, ...state === "proposed" && { waiting: true },
      };
    }),
  }));
  return Promise.all([company, team, ...assistants, yours].flatMap(({ notes }) => notes));
}

/** Writes one for its owner about an app, or changes the one that they have. */
export async function keepNote(person: Person, owner: Owner, app: string, { text, hidden }: NoteText, id?: string) {
  mayChange(person, owner);
  const who = whoIn(person, owner), asker = by(person, who.team);
  const old = id ?? (await ask(() => additions().list({ by: asker, kind: "rule" }))).find(each => about(app)(each) && same(each.who, who))?.id;
  const note = { text: text.trim(), hide: hidden };
  if (old) await ask(() => additions().update(old, { by: asker, ...note }));
  else await ask(() => additions().create({ by: asker, kind: "rule", name: app, who, server: app, ...note }));
}

export async function writeNote(person: Person, owner: Owner, id: string, whose: Owner, note: NoteText, old?: string) {
  const { addition: { name } } = await one(person, owner, id);
  if (old && !about(name)((await one(person, whose, old)).addition)) throw new Refused(404, "This is not here any more.");
  await keepNote(person, whose, name, note, old);
}

/** Takes out what the owner of an app said about it, when the app goes. */
export async function forgetNotes(person: Person, owner: Owner, app: string) {
  const who = whoIn(person, owner), asker = by(person, who.team);
  const theirs = (await ask(() => found(asker))).filter(each => about(app)(each) && same(each.who, who));
  await Promise.all(theirs.map(({ id }) => ask(() => additions().remove(id, { by: asker }))));
}
