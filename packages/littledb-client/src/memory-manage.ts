// Every memory layer for pages the developer builds: what `db.memory.manage()` returns.
import { z } from "zod";
import { copyGroups, invalidMemoryResponse, memoryRequest, readMemory, rejectCopySelectors, groupsAgree, selectedCopy, type MemoryGroups } from "./memory-groups.js";
import { LittleDBError, type Transport } from "./http.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "./memory-environment.js";

export type MemoryManageOptions = {
  /**
   * The signed-in person your app acts for. LittleDB keeps it in the note's history and the audit
   * log. It grants nothing: check on your server what this person may see and change.
   */
  readonly by?: { readonly id: string; readonly name?: string | undefined } | undefined;
  /** Overrides LITTLEDB_MEMORY_ENV. Omit both to use production. */
  readonly environment?: string | undefined;
};

export type MemoryLayerInfo = {
  readonly id: string;
  readonly name: string;
  /** True when each person has their own copy of the layer. */
  readonly personal: boolean;
  /** The keys that pick a copy. Other project groups may also keep copies apart. */
  readonly keys: readonly string[];
  /** Groups that keep things apart, and that this layer is shared across all the same. */
  readonly across: readonly string[];
};

export type MemoryCopyInfo = {
  readonly groups: MemoryGroups;
  /** The person this copy belongs to, in a personal layer. */
  readonly user?: string;
  /** How many notes it holds. */
  readonly notes: number;
  readonly updatedAt: string | null;
};

export type MemoryNote = {
  readonly id: string;
  readonly path: string;
  /** The one-line description the agent sees first. */
  readonly summary: string | null;
  readonly content: string;
  readonly updatedAt: string;
  /**
   * What last changed the note: an agent in a chat, a person, your code, or LittleDB itself. `id`
   * and `name` are the person's, from the chat or from `by`.
   */
  readonly changedBy: { readonly kind: "agent" | "person" | "code" | "littledb"; readonly id?: string; readonly name?: string };
  /** Why it changed, when that was written down. */
  readonly why?: string;
  /** The reply that last changed it, when an agent did. */
  readonly traceId?: string;
};

export type PersonMemoryNotes = {
  readonly layer: { readonly id: string; readonly name: string };
  /** The hosted agent that keeps these notes. Null for an agent that runs on your own server. */
  readonly agent: string | null;
  readonly groups: MemoryGroups;
  readonly notes: readonly MemoryNote[];
};

export type MemoryManager = {
  /** Every published layer, shared and personal. */
  layers(): Promise<readonly MemoryLayerInfo[]>;
  /** One layer and each copy that has notes: which team has how many, and when one last changed. */
  layer(id: string): Promise<MemoryLayerInfo & { readonly copies: readonly MemoryCopyInfo[] }>;
  /** The notes in one copy of a shared layer. */
  notes(layer: string, options?: { readonly groups?: MemoryGroups | undefined }): Promise<readonly MemoryNote[]>;
  /** One person's own notes, by the user ID your app signs for them. Opening another person's is in the audit log. */
  personNotes(options: {
    readonly user: string;
    /** Only the notes this hosted agent keeps, by its name. */
    readonly agent?: string | undefined;
    readonly groups?: MemoryGroups | undefined;
  }): Promise<readonly PersonMemoryNotes[]>;
  /** Add a note to a shared layer, or replace the one at this path. */
  saveNote(note: {
    readonly layer: string;
    readonly groups?: MemoryGroups | undefined;
    readonly path: string;
    readonly content: string;
  }): Promise<void>;
  /** Remove a note. Give `user` when a person removes their own: a note that isn't theirs then answers 404. */
  removeNote(id: string, options?: { readonly user?: string | undefined }): Promise<void>;
};

const origin = z.object({
  kind: z.string(), by: z.object({ id: z.string(), label: z.string().nullable() }).nullable(),
  actorName: z.string().nullish(), note: z.string().nullish(), traceId: z.string().nullish(),
});
const file = z.object({
  id: z.string(), path: z.string(), summary: z.string().nullable(), content: z.string(),
  updatedAt: z.string(), origin: origin.nullable(),
});
const layerSchema = z.object({ id: z.string(), name: z.string(), personal: z.boolean(), keys: z.array(z.string()), across: z.array(z.string()).default([]), state: z.string() });
const copySchema = selectedCopy.extend({
  user: z.string().nullable(), files: z.int().nonnegative(), lastWriteAt: z.string().nullable(),
});
const personalLayer = selectedCopy.extend({
  layer: layerSchema.pick({ id: true, name: true }),
  agent: z.object({ id: z.string(), slug: z.string().nullable() }).nullable(), notes: z.array(file),
});

const layerInfo = ({ id, name, personal, keys, across }: z.infer<typeof layerSchema>): MemoryLayerInfo => ({ id, name, personal, keys, across });

/** A hosted agent names a signed-in person `u:<user ID>`. */
const appUser = (id: string) => id.replace(/^u:/, "");

function noteOf({ id, path, summary, content, updatedAt, origin }: z.infer<typeof file>): MemoryNote {
  const kind = origin?.kind === "agent" || origin?.kind === "code" ? origin.kind
    : origin?.kind === "person" || origin?.kind === "restore" ? "person" : "littledb";
  const name = origin?.by ? origin.by.label : origin?.actorName;
  return {
    id, path, summary, content, updatedAt,
    changedBy: { kind, ...(origin?.by ? { id: appUser(origin.by.id) } : {}), ...(name ? { name } : {}) },
    ...(origin?.note ? { why: origin.note } : {}),
    ...(origin?.kind === "agent" && origin.traceId ? { traceId: origin.traceId } : {}),
  };
}

function copyInfo({ groups: all, user, files, lastWriteAt }: z.infer<typeof copySchema>): MemoryCopyInfo {
  const { agent, scope: _scope, ...groups } = all;
  return {
    groups,
    ...(user === null ? {} : { user: agent === undefined ? user : appUser(user) }),
    notes: files,
    updatedAt: lastWriteAt,
  };
}

export function createMemoryManager(transport: Transport, { by, environment }: MemoryManageOptions, offline = false): MemoryManager {
  if (environment !== undefined && !isMemoryEnvironmentName(environment)) {
    throw new TypeError(`db.memory.manage environment must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  const headers = by === undefined ? {} : {
    "x-littledb-by": encodeURIComponent(by.id),
    ...(by.name === undefined ? {} : { "x-littledb-by-name": encodeURIComponent(by.name) }),
  };
  const request = (method: "GET" | "PUT" | "DELETE", path: string, query: Record<string, string | undefined> = {}, body?: unknown) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries({ ...query, env: environment })) if (value !== undefined) params.set(name, value);
    return memoryRequest(transport, method, `/memory/${path}${params.size ? `?${params}` : ""}`, body, headers);
  };
  const space = (layer: string) => `spaces/${encodeURIComponent(layer)}`;

  return {
    async layers() {
      if (offline) return [];
      const { layers } = readMemory(z.object({ layers: z.array(layerSchema) }), await request("GET", "layers"));
      return layers.filter(({ state }) => state === "live").map(layerInfo);
    },
    async layer(id) {
      const [detail, list] = await Promise.all([
        request("GET", `layers/${encodeURIComponent(id)}`),
        request("GET", space(id)),
      ]);
      const { layer } = readMemory(z.object({ layer: layerSchema }), detail);
      const { copies } = readMemory(z.object({ copies: z.array(copySchema) }), list);
      if (layer.id !== id) invalidMemoryResponse();
      return { ...layerInfo(layer), copies: copies.filter(({ files }) => files > 0).map(copyInfo) };
    },
    async notes(layer, options = {}) {
      const groups = copyGroups(options);
      if (offline) return [];
      const answer = await request("GET", `${space(layer)}/files`, { groups: JSON.stringify(groups) });
      const result = readMemory(selectedCopy.extend({ files: z.array(file) }), answer);
      if (!groupsAgree(result.groups, groups)) invalidMemoryResponse();
      return result.files.map(noteOf);
    },
    async personNotes(options) {
      const { user, agent } = options;
      if (typeof user !== "string" || !user.trim() || (agent !== undefined && (typeof agent !== "string" || !agent.trim()))) {
        throw new TypeError("Supply a person and, if selected, a hosted agent.");
      }
      const groups = copyGroups(options, "agent");
      if (offline) return [];
      const answer = await request("GET", "people/notes", { user, groups: JSON.stringify(groups) });
      const { layers } = readMemory(z.object({ layers: z.array(personalLayer) }), answer);
      if (layers.some(copy => !groupsAgree(copy.groups, groups))) invalidMemoryResponse();
      if (agent !== undefined && layers.some((copy) => copy.agent?.slug === null)) {
        throw new LittleDBError("LittleDB couldn't name this person's agents, so it can't pick the notes of one. Try again.", 503, "unavailable");
      }
      return layers.filter((copy) => agent === undefined || copy.agent?.slug === agent).map(({ layer, agent: owner, groups, notes }) => ({
        layer, agent: owner && (owner.slug ?? owner.id), groups, notes: notes.map(noteOf),
      }));
    },
    async saveNote(note) {
      const { layer, path, content } = note;
      const result = await request("PUT", `${space(layer)}/files`, {}, { groups: copyGroups(note), path, content });
      readMemory(z.object({ revision: z.string().min(1) }), result);
    },
    async removeNote(id, options = {}) {
      rejectCopySelectors(options);
      const { user } = options;
      await request("DELETE", `files/${encodeURIComponent(id)}`, { user });
    },
  };
}
