import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db.ts";
import { assistantFolder, listFolder } from "./local.ts";
import { noteFrom, type Keeper, type Notebook } from "./notes.ts";
import { listPeople, type Person } from "./people.ts";
import { localNote } from "./schema.ts";

const teamFolder = "team-";

/**
 * The assistant's notes on this computer: the folders that `agents/assistant/local.ts` gives it.
 * `turbopackIgnore` keeps the build from packing the whole project because of these paths.
 */
export const localMemory = ({ id: me }: Person): Notebook => ({
  async notes(keeper) {
    const folder = folderOf(keeper);
    const by = keeper.kind === "team" ? taughtBy(keeper.id, me) : undefined;
    return notesIn(folder).map(({ file, changedAt }) => ({
      id: file,
      ...noteFrom(readFileSync(/* turbopackIgnore: true */ `${folder}/${file}`, "utf8"), file),
      changedAt,
      by: by?.get(file),
      // These files are part of the project, so only a developer changes them.
      ...keeper.kind === "company" && { fixed: true },
    }));
  },
  async remove(keeper, id) {
    rmSync(/* turbopackIgnore: true */ `${folderOf(keeper)}/${id}`, { force: true });
  },
  async teams() {
    return listFolder(assistantFolder).filter(name => name.startsWith(teamFolder)).flatMap(name => {
      const id = decodeURIComponent(name.slice(teamFolder.length));
      const changedAt = notesIn(folderOf({ kind: "team", id })).map(note => note.changedAt).sort().at(-1);
      return changedAt ? { id, changedAt } : [];
    });
  },
});

const notesIn = (folder: string) => listFolder(folder, true).filter(file => file.endsWith(".md")).map(file => (
  { file, changedAt: statSync(/* turbopackIgnore: true */ `${folder}/${file}`).mtime.toISOString() }
));

function folderOf(keeper: Keeper) {
  if (keeper.kind === "company") return join("world", "company");
  return join(assistantFolder, keeper.kind === "team" ? `${teamFolder}${encodeURIComponent(keeper.id)}` : `person-${keeper.id}`, "memory");
}

/** Remembers in whose conversation the assistant wrote these notes. */
export function noteTaught(notes: string, files: string[], person: string) {
  for (const file of files) db().insert(localNote).values({ notes, file, person }).onConflictDoUpdate({ target: [localNote.notes, localNote.file], set: { person } }).run();
}

function taughtBy(notes: string, me: string) {
  const names = new Map(listPeople().map(({ id, name }) => [id, id === me ? "You" : name]));
  return new Map(db().select().from(localNote).where(eq(localNote.notes, notes)).all().map(({ file, person }) => [file, names.get(person)]));
}
