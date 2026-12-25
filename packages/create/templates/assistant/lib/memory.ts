import { littleDBFromEnv, LittleDBError } from "@little-stack/littledb";
import { littleDBMemory } from "./littledb-memory.ts";
import { connection } from "./littledb.ts";
import { localMemory } from "./local-memory.ts";
import { access, type Owner } from "./memory-access.ts";
import type { Note, Notebook } from "./notes.ts";
import { listTeams, notesOf, type Person, type TeamNotes } from "./people.ts";
import { Refused } from "./refused.ts";

/** Some notes, the newest first, and whether this person may take one out. */
export type Part = { owner: Owner; notes: Note[]; forget: boolean };

export type Remembered = {
  yours: Part; team: Part; company: Part;
  /** The team whose notes are shown, every team this person may look at, and for an admin which team reads which notes. */
  shown: string; choices: string[]; teams?: TeamNotes[];
};

function notebook(person: Person): Notebook | null {
  if (!connection()) return localMemory;
  return littleDBFromEnv().offline ? null : littleDBMemory(person);
}

/** Null when the app has no key that can open the memory. */
export async function memoryPage(person: Person, wanted?: string) {
  try {
    return await remembered(person, wanted);
  } catch (error) {
    if (error instanceof LittleDBError && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}

async function remembered(person: Person, wanted?: string): Promise<Remembered | null> {
  const book = notebook(person);
  if (!book) return null;
  const part = async (owner: Owner): Promise<Part> => {
    const notes = await book.notes(owner);
    return { owner, notes: notes.sort((a, b) => b.changedAt.localeCompare(a.changedAt)), forget: access(person, owner) === "forget" };
  };
  const may = (id: string) => access(person, { kind: "team", id }) !== "none";
  const teams = listTeams();
  const own = notesOf(person.team);
  const shown = wanted && may(wanted) ? wanted : own;
  // A call to LittleDB can take a second, so these go out together.
  const [yours, team, company, others] = await Promise.all([
    part({ kind: "person", id: person.id }), part({ kind: "team", id: shown }), part({ kind: "company" }), person.role === "admin" ? book.teams() : [],
  ]);
  const choices = [...new Set([own, shown, ...teams.map(({ notes }) => notes), ...others])].filter(may).sort();
  return { yours, team, company, shown, choices, ...person.role === "admin" && { teams } };
}

/** Takes a note out for everyone who reads it. */
export async function forgetNote(person: Person, owner: Owner, id: string) {
  if (access(person, owner) !== "forget") throw new Refused(403, "You cannot take this note out.");
  const book = notebook(person);
  // The note must be one of these, whatever name the request gave.
  const note = (await book?.notes(owner))?.find(each => each.id === id);
  if (!book || !note) throw new Refused(404, "This note is not here any more.");
  if (note.fixed) throw new Refused(409, "This note is part of the project's files.");
  await book.remove(owner, id);
}
