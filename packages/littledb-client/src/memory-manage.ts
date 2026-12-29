// Every memory layer for pages the developer builds: what `db.memory.manage()` returns.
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

/** Key values that pick one copy of a layer, such as `{ team: "sales" }`. `org` can be one of them. */
export type MemoryKeyValues = Readonly<Record<string, string>>;

export type MemoryLayerInfo = {
  readonly id: string;
  readonly name: string;
  /** True when each person has their own copy of the layer. */
  readonly personal: boolean;
  /** The keys that pick a copy. Empty when everyone in an organization shares one. */
  readonly keys: readonly string[];
};

export type MemoryCopyInfo = {
  readonly keys: MemoryKeyValues;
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
  readonly keys: MemoryKeyValues;
  readonly notes: readonly MemoryNote[];
};

export type MemoryManager = {
  /** Every published layer, shared and personal. */
  layers(): Promise<readonly MemoryLayerInfo[]>;
  /** One layer and each copy that has notes: which team has how many, and when one last changed. */
  layer(id: string): Promise<MemoryLayerInfo & { readonly copies: readonly MemoryCopyInfo[] }>;
  /** The notes in one copy of a shared layer. */
  notes(layer: string, options?: { readonly keys?: MemoryKeyValues | undefined }): Promise<readonly MemoryNote[]>;
  /** One person's own notes, by the user ID your app signs for them. Opening another person's is in the audit log. */
  personNotes(options: {
    readonly user: string;
    /** Only the notes this hosted agent keeps, by its name. */
    readonly agent?: string | undefined;
    readonly org?: string | undefined;
  }): Promise<readonly PersonMemoryNotes[]>;
  /** Add a note to a shared layer, or replace the one at this path. */
  saveNote(note: {
    readonly layer: string;
    readonly keys?: MemoryKeyValues | undefined;
    readonly path: string;
    readonly content: string;
  }): Promise<void>;
  /** Remove a note. Give `user` when a person removes their own: a note that isn't theirs then answers 404. */
  removeNote(id: string, options?: { readonly user?: string | undefined }): Promise<void>;
};

type Origin = { kind: string; by: { id: string; label: string | null } | null; actorName?: string | null; note?: string | null; traceId?: string | null };
type File = { id: string; path: string; summary: string | null; content: string; updatedAt: string; origin: Origin | null };
type Layer = { id: string; name: string; personal: boolean; keys: string[]; state: string };
type Copy = { org: string; user: string | null; keyValues?: Record<string, string>; files: number; lastWriteAt: string | null };

const DEFAULT_ORG = "default";

const layerInfo = ({ id, name, personal, keys }: Layer): MemoryLayerInfo => ({ id, name, personal, keys });

/** A hosted agent names a signed-in person `u:<user ID>`. */
const appUser = (id: string) => id.replace(/^u:/, "");

function noteOf({ id, path, summary, content, updatedAt, origin }: File): MemoryNote {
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

function copyInfo({ org, user, keyValues, files, lastWriteAt }: Copy): MemoryCopyInfo {
  const { agent, scope: _scope, ...keys } = keyValues ?? {};
  return {
    keys: { ...keys, ...(org === DEFAULT_ORG ? {} : { org }) },
    ...(user === null ? {} : { user: agent === undefined ? user : appUser(user) }),
    notes: files,
    updatedAt: lastWriteAt,
  };
}

/** LittleDB takes the organization beside the layer's own keys. */
const copyOf = ({ org, ...keys }: MemoryKeyValues = {}) => ({ ...(org === undefined ? {} : { org }), keys });

export function createMemoryManager(transport: Transport, { by, environment }: MemoryManageOptions): MemoryManager {
  if (environment !== undefined && !isMemoryEnvironmentName(environment)) {
    throw new TypeError(`db.memory.manage environment must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  const headers = by === undefined ? {} : {
    "x-littledb-by": encodeURIComponent(by.id),
    ...(by.name === undefined ? {} : { "x-littledb-by-name": encodeURIComponent(by.name) }),
  };
  const request = <T>(method: "GET" | "PUT" | "DELETE", path: string, query: Record<string, string | undefined> = {}, body?: unknown) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries({ ...query, env: environment })) if (value !== undefined) params.set(name, value);
    return transport.request<T>(method, `/memory/${path}${params.size ? `?${params}` : ""}`, body, { headers });
  };
  const space = (layer: string) => `spaces/${encodeURIComponent(layer)}`;

  return {
    async layers() {
      const { layers = [] } = await request<{ layers?: Layer[] }>("GET", "layers");
      return layers.filter(({ state }) => state === "live").map(layerInfo);
    },
    async layer(id) {
      const [{ layer }, { copies }] = await Promise.all([
        request<{ layer: Layer }>("GET", `layers/${encodeURIComponent(id)}`),
        request<{ copies: Copy[] }>("GET", space(id)),
      ]);
      return { ...layerInfo(layer), copies: copies.filter(({ files }) => files > 0).map(copyInfo) };
    },
    async notes(layer, { keys: values } = {}) {
      const { org, keys } = copyOf(values);
      const { files = [] } = await request<{ files?: File[] }>("GET", `${space(layer)}/files`, { org, keys: JSON.stringify(keys) });
      return files.map(noteOf);
    },
    async personNotes({ user, agent, org }) {
      const { layers = [] } = await request<{
        layers?: { layer: { id: string; name: string }; agent: { id: string; slug: string | null } | null; keys: Record<string, string>; notes: File[] }[];
      }>("GET", "people/notes", { user, org });
      if (agent !== undefined && layers.some((copy) => copy.agent?.slug === null)) {
        throw new LittleDBError("LittleDB couldn't name this person's agents, so it can't pick the notes of one. Try again.", 503, "unavailable");
      }
      return layers.filter((copy) => agent === undefined || copy.agent?.slug === agent).map(({ layer, agent: owner, keys, notes }) => ({
        layer, agent: owner && (owner.slug ?? owner.id), keys, notes: notes.map(noteOf),
      }));
    },
    async saveNote({ layer, keys, path, content }) {
      await request("PUT", `${space(layer)}/files`, {}, { ...copyOf(keys), path, content });
    },
    async removeNote(id, { user } = {}) {
      await request("DELETE", `files/${encodeURIComponent(id)}`, { user });
    },
  };
}
