import { littleDBFromEnv, LittleDBError } from "@little-stack/littledb";
import { assistantOf, assistantsOf, isAssistantNotes, notesOfAssistant, type SharedAssistant } from "./assistants.ts";
import { littleDBMemory } from "./littledb-memory.ts";
import { connection } from "./littledb.ts";
import { localMemory } from "./local-memory.ts";
import { access, type Owner } from "./memory-access.ts";
import { setTeamWriters, teamMemory, type TeamMemory } from "./memory-writers.ts";
import type { Keeper, Note, Notebook } from "./notes.ts";
import { listTeams, notesOf, type Person, type TeamNotes } from "./people.ts";
import { Refused } from "./refused.ts";

/** Some notes, the newest first, and whether this person may take one out. */
export type Part = { owner: Owner; notes: Note[]; forget: boolean };

export type Remembered = {
  yours: Part; team: Part & TeamMemory; company: Part;
  /** What each shared assistant of this person knows. One that belongs to a team knows the team's notes, so it is in `readers`. */
  assistants: (Part & { assistant: SharedAssistant })[]; readers: string[];
  /** The team whose notes are shown, every team this person may look at, and for an admin which team reads which notes. */
  shown: string; choices: string[]; teams?: TeamNotes[];
};

/** False when the app has no key for LittleDB. */
export const opensMemory = () => !connection() || !littleDBFromEnv().offline;

function notebook(person: Person): Notebook | null {
  if (!connection()) return localMemory(person);
  return opensMemory() ? littleDBMemory(person) : null;
}

/** Null when the app has no key that can open the memory. */
async function ifOpen<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof LittleDBError && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}

const newestFirst = (notes: Note[]) => notes.sort((a, b) => b.changedAt.localeCompare(a.changedAt));

/** A shared assistant's notes are kept under a name of their own, like a team's. */
function keeperOf(person: Person, owner: Owner): Keeper {
  if (owner.kind === "company") return owner;
  const { kind, id } = owner;
  return kind === "assistant" ? { kind: "team", id: notesOfAssistant(assistantOf(person, id)) } : { kind, id };
}

async function partOf(person: Person, book: Notebook, owner: Owner): Promise<Part> {
  return { owner, notes: newestFirst(await book.notes(keeperOf(person, owner))), forget: access(person, owner) === "forget" };
}

/** Null when the app has no key that can open the memory. */
export const memoryPage = (person: Person, wanted?: string) => ifOpen(() => remembered(person, wanted));

async function remembered(person: Person, wanted?: string): Promise<Remembered | null> {
  const book = notebook(person);
  if (!book) return null;
  const may = (id: string) => access(person, { kind: "team", id }) !== "none";
  const teams = listTeams();
  const own = notesOf(person.team);
  const shown = wanted && may(wanted) ? wanted : own;
  const shared = assistantsOf(person);
  // A call to LittleDB can take a second, so these go out together.
  const [yours, team, company, others, assistants] = await Promise.all([
    partOf(person, book, { kind: "person", id: person.id }), partOf(person, book, { kind: "team", id: shown }), partOf(person, book, { kind: "company" }),
    person.role === "admin" ? book.teams() : [],
    Promise.all(shared.filter(({ team }) => team === undefined).map(async assistant => ({ ...await partOf(person, book, { kind: "assistant", id: assistant.id }), assistant }))),
  ]);
  const withNotes = others.map(({ id }) => id).filter(id => !isAssistantNotes(id));
  const choices = [...new Set([own, shown, ...teams.map(({ notes }) => notes), ...withNotes])].filter(may).sort();
  const readers = shared.filter(each => each.team !== undefined && notesOfAssistant(each) === shown).map(({ name }) => name);
  return { yours, team: { ...team, ...teamMemory(person, shown) }, company, assistants, readers, shown, choices, ...person.role === "admin" && { teams } };
}

/** What one shared assistant knows. Null when the app has no key that can open the memory. */
export const assistantNotes = (person: Person, id: string) => ifOpen(async () => {
  const book = notebook(person);
  return book && partOf(person, book, { kind: "assistant", id });
});

/** The notes under this name, for what the app itself does with them. Null when it has no key that can open the memory. */
export async function sharedNotes(person: Person, notes: string) {
  const found = await ifOpen(async () => notebook(person)?.notes({ kind: "team", id: notes }));
  return found ? newestFirst(found) : null;
}

/** Takes out everything under this name. */
export async function forgetNotes(person: Person, notes: string) {
  await Promise.all((await sharedNotes(person, notes) ?? []).map(({ id }) => notebook(person)!.remove({ kind: "team", id: notes }, id)));
}

let known: { learned: Promise<Map<string, number>>; until: number } | undefined;

/** When each set of shared notes last changed. Every open page asks this, so LittleDB is asked at most twice a minute. */
export function learnedAt(person: Person) {
  if (!known || Date.now() > known.until) {
    const learned = ifOpen(async () => notebook(person)?.teams()).then(teams => {
      const latest = new Map<string, number>();
      for (const { id, changedAt } of teams ?? []) latest.set(id, Math.max(latest.get(id) ?? 0, Date.parse(changedAt)));
      return latest;
    });
    known = { learned, until: Date.now() + (connection() ? 30_000 : 0) };
    learned.catch(() => { known = undefined; });
  }
  return known.learned;
}

/** Says who can update what a team remembers. Null is everyone who reads it. */
export function changeWriters(person: Person, memory: string, writers: string[] | null) {
  if (access(person, { kind: "team", id: memory }) !== "forget") throw new Refused(403, "You can't change who updates this memory.");
  setTeamWriters(person, memory, writers);
}

/** Takes a note out for everyone who reads it. */
export async function forgetNote(person: Person, owner: Owner, id: string) {
  if (access(person, owner) !== "forget") throw new Refused(403, "You can't forget this one.");
  const book = notebook(person);
  const keeper = keeperOf(person, owner);
  // The note must be one of these, whatever name the request gave.
  const note = (await book?.notes(keeper))?.find(each => each.id === id);
  if (!book || !note) throw new Refused(404, "This is forgotten already.");
  if (note.fixed) throw new Refused(409, "This is part of the project's files.");
  await book.remove(keeper, id);
  // LittleDB's reviewer learns from it. It hears which memory that was and never what it said, because the person wants that gone.
  if (note.trace) await littleDBFromEnv().logUserAction("Deleted a saved memory", { traceId: note.trace, userId: `u:${person.id}`, metadata: { memoryId: id, memoryOf: owner.kind } });
}
