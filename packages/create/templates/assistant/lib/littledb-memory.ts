import { littleDBFromEnv, type MemoryManager, type MemoryNote } from "@little-stack/littledb";
import { noteFrom, type Note, type Notebook } from "./notes.ts";
import type { Person } from "./people.ts";

/** The deployed assistant's notes. LittleDB keeps a record of who opened them and took one out, so every call names the person. */
export function littleDBMemory({ id, name }: Person): Notebook {
  const memory = littleDBFromEnv().memory.manage({ by: { id, name } });
  let layers: ReturnType<MemoryManager["layers"]> | undefined;
  /** A team's layers have the key `team`, and the company's have none. See the Memory section of the README. */
  const sharedLayers = async (kind: "team" | "company") =>
    (await (layers ??= memory.layers())).filter(({ personal, keys }) => !personal && keys.join() === (kind === "team" ? "team" : ""));
  return {
    async notes(owner) {
      if (owner.kind === "person") return (await memory.personNotes({ user: owner.id })).flatMap(({ notes }) => notes.map(noteOf));
      const keys: Record<string, string> = owner.kind === "team" ? { team: owner.id } : {};
      const notes = await Promise.all((await sharedLayers(owner.kind)).map(layer => memory.notes(layer.id, { keys })));
      return notes.flat().map(note => ({ ...noteOf(note), by: note.changedBy.id === id ? "You" : note.changedBy.name }));
    },
    async remove(owner, note) {
      await memory.removeNote(note, owner.kind === "person" ? { user: owner.id } : {});
    },
    async teams() {
      const layers = await Promise.all((await sharedLayers("team")).map(({ id }) => memory.layer(id)));
      return layers.flatMap(({ copies }) => copies.flatMap(({ keys }) => keys.team ?? []));
    },
  };
}

function noteOf({ id, path, content, updatedAt, changedBy, why }: MemoryNote): Note {
  return { id, ...noteFrom(content, path), changedAt: updatedAt, corrected: changedBy.kind === "littledb", why };
}
