import { eq } from "drizzle-orm";
import { db } from "./db.ts";
import { listPeople, notesOf, type Person } from "./people.ts";
import { memoryWriter } from "./schema.ts";

// Everyone who reads a shared memory can also update it, until somebody picks who can.

export type Reader = Pick<Person, "id" | "name" | "team">;
export type Writer = Pick<Person, "id" | "name">;

/** The only ones who can update this memory, out of those who read it. Null while everyone can, also when the last of them is gone. */
export function writersOf(memory: string, readers: Writer[]): Writer[] | null {
  const picked = new Set(db().select().from(memoryWriter).where(eq(memoryWriter.memory, memory)).all().map(({ person }) => person));
  const writers = readers.filter(({ id }) => picked.has(id)).map(({ id, name }) => ({ id, name }));
  return writers.length ? writers : null;
}

/** Null lets everyone who reads it update it again. */
export function setWriters(memory: string, writers: string[] | null) {
  db().transaction(tx => {
    tx.delete(memoryWriter).where(eq(memoryWriter.memory, memory)).run();
    if (writers?.length) tx.insert(memoryWriter).values([...new Set(writers)].map(person => ({ memory, person }))).run();
  });
}

export type TeamMemory = { readers: Reader[]; writers: Writer[] | null; may: boolean };

/** Everyone in a team that has this memory. */
export const readersOf = (memory: string): Reader[] =>
  listPeople().filter(({ state, team }) => state === "active" && notesOf(team) === memory).map(({ id, name, team }) => ({ id, name, team }));

/** Who reads what a team remembers, who can update it, and whether this person can. An admin always can. */
export function teamMemory(person: Pick<Person, "id" | "role">, memory: string): TeamMemory {
  const readers = readersOf(memory);
  const writers = writersOf(memory, readers);
  return { readers, writers, may: !writers || person.role === "admin" || writers.some(({ id }) => id === person.id) };
}

/** Whoever can update a team's memory can say who else can, and stays one of them. */
export function setTeamWriters(person: Person, memory: string, writers: string[] | null) {
  const { readers } = teamMemory(person, memory);
  setWriters(memory, writers && [person.id, ...writers].filter(id => readers.some(each => each.id === id)));
}
