import { littleDBFromEnv, type MemoryManager, type MemoryNote } from "@little-stack/littledb";
import { groupsOf } from "./littledb.ts";
import { noteFrom, type Note, type Notebook } from "./notes.ts";
import { notesOf, type Person } from "./people.ts";

/** Every page needs the layers before it can ask for their notes. They hardly ever change, so the app asks for them once a minute. */
let known: { layers: ReturnType<MemoryManager["layers"]>; until: number } | undefined;

function layersOf(memory: MemoryManager) {
  if (!known || Date.now() > known.until) {
    const layers = memory.layers();
    known = { layers, until: Date.now() + 60_000 };
    layers.catch(() => { known = undefined; });
  }
  return known.layers;
}

/** The deployed assistant's notes. LittleDB keeps a record of who opened them and took one out, so every call names the person. */
export function littleDBMemory({ id, name, team }: Person): Notebook {
  const memory = littleDBFromEnv().memory.manage({ by: { id, name } });
  /** A team's layers have the key `team`, and the company's don't. See the Memory section of the README. */
  const sharedLayers = async (kind: "team" | "company") => (await layersOf(memory)).filter(({ personal, keys }) =>
    !personal && keys.every(key => key === "company" || key === "team") && keys.includes("team") === (kind === "team"));
  return {
    async notes(keeper) {
      const groups = groupsOf(keeper.kind === "team" ? keeper.id : notesOf(team));
      if (keeper.kind === "person") return (await memory.personNotes({ user: keeper.id, groups })).flatMap(({ notes }) => notes.map(noteOf));
      const notes = await Promise.all((await sharedLayers(keeper.kind)).map(async ({ id: layer }) => (
        (await memory.notes(layer, { groups })).map(note => ({ ...noteOf(note), by: note.changedBy.id === id ? "You" : note.changedBy.name }))
      )));
      return notes.flat();
    },
    async remove(keeper, note) {
      await memory.removeNote(note, keeper.kind === "person" ? { user: keeper.id } : {});
    },
    async teams() {
      const layers = await Promise.all((await sharedLayers("team")).map(({ id }) => memory.layer(id)));
      return layers.flatMap(({ copies }) => copies.flatMap(({ groups: { team }, updatedAt }) => team && updatedAt ? { id: team, changedAt: updatedAt } : []));
    },
  };
}

function noteOf({ id, path, content, updatedAt, changedBy, why, traceId }: MemoryNote): Note {
  return { id, ...noteFrom(content, path), changedAt: updatedAt, corrected: changedBy.kind === "littledb", why, trace: traceId };
}
