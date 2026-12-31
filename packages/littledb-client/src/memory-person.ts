// The memory layers as one signed-in person may use them: what `db.memory.forPerson()` returns.
import { z } from "zod";
import { LittleDBError, type Transport } from "./http.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "./memory-environment.js";
import { copyGroups, type MemoryGroups } from "./memory-groups.js";
import { parseMemoryRoles } from "./memory-roles.js";
import { clipText, sha256Hex } from "./util.js";

export type MemoryForPersonOptions = {
  /** The agent whose layers to share, such as `harness:site-editor`. */
  readonly subject: string;
  /** The signed-in person, checked by your server. Their ID fills the layers' `person` key. */
  readonly person: { readonly id: string; readonly name?: string | undefined };
  /** The person's roles here. LittleDB gives them each layer's level for these. `[]` is no role. */
  readonly roles: readonly string[];
  /** The groups for this work, such as `{ site: "corner-shop" }`. */
  readonly groups?: MemoryGroups | undefined;
  /** `false` leaves out the layers that nobody else reads. */
  readonly personal?: boolean | undefined;
  /** Overrides LITTLEDB_MEMORY_ENV. Omit both to use production. */
  readonly environment?: string | undefined;
};

export type SharedLayer = {
  readonly name: string;
  /** The first part of the path of each of its notes. */
  readonly slug: string;
  /** True when nobody else reads this copy. */
  readonly personal: boolean;
  /** What this person may do here. LittleDB decides, from their roles. */
  readonly level: "read" | "suggest" | "write";
  /** True when somebody approves a change before others see it. */
  readonly waits: boolean;
  readonly belongs?: string;
  readonly notFor?: string;
};

export type SharedNoteSummary = {
  /** The layer and the file, such as `site-notes/checkout.md`. */
  readonly path: string;
  /** The name of the layer. */
  readonly layer: string;
  readonly summary: string | null;
  /** Give it back when you save or remove the note, so a change by somebody else in between is noticed. */
  readonly version: string;
  /** When it was changed last, when LittleDB says so. */
  readonly updatedAt?: string;
  /** Who changed it last. LittleDB tells it to a key that has the Memory permission too. */
  readonly by?: string;
  /** This person's own change, which nobody approved yet. */
  readonly waiting?: true;
};

export type SharedNote = SharedNoteSummary & { readonly content: string };

export type SaveResult =
  | { readonly status: "saved" | "waiting" | "unchanged" }
  /** Somebody else changed the note first, and nothing was saved. `note` is how it is now, or null when it is gone. */
  | { readonly status: "changed"; readonly note: SharedNote | null };

export type PersonNotes = {
  /** The layers this person may read, and their notes, the newest first. With `words`, only notes that hold all of them. */
  list(options?: { readonly words?: string | undefined }): Promise<{ readonly layers: readonly SharedLayer[]; readonly notes: readonly SharedNoteSummary[] }>;
  read(path: string): Promise<SharedNote | undefined>;
  /** Save a note. Leave `version` out for a new one. */
  save(note: { readonly path: string; readonly content: string; readonly version?: string | undefined }): Promise<SaveResult>;
  remove(note: { readonly path: string; readonly version: string }): Promise<SaveResult>;
};

/** The code of a refusal whose message is written for the person or their agent. */
export const NOTE_REFUSED = "note_refused";

const refused = (message: string, status: number) => new LittleDBError(message, status, NOTE_REFUSED);

const strings = z.record(z.string(), z.string());
const loadAnswer = z.object({
  memoryEnv: z.unknown().optional(),
  layers: z.array(z.object({
    layer: z.object({
      slug: z.string().min(1), name: z.string(), personal: z.boolean(),
      writable: z.boolean(), level: z.enum(["read", "suggest", "write"]), waits: z.boolean(),
      belongs: z.string().optional(), notFor: z.string().optional(),
    }),
    files: strings,
    revisions: strings,
    lease: z.string().min(1),
    notes: z.record(z.string(), z.object({
      at: z.string(), by: z.string().optional(), kind: z.enum(["agent", "person", "code", "littledb"]).optional(), waiting: z.literal(true).optional(),
    })).optional(),
  })),
});
type Loaded = z.infer<typeof loadAnswer>["layers"][number];

const storeAnswer = z.object({ status: z.enum(["saved", "waiting", "unchanged", "changed"]) });

function parsed<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.output<Schema> {
  const result = schema.safeParse(answer);
  if (!result.success) throw new LittleDBError("LittleDB answered in a way this package does not know.", 502, "unexpected_response");
  return result.data;
}

const SUMMARY_CHARS = 200;

/** The one line LittleDB shows for a note: its `description`, else the start of its text. */
function summaryOf(text: string): string | null {
  const [header, block] = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text) ?? ["", ""];
  const described = /^description:[ \t]*(.+)$/mu.exec(block)?.[1]?.trim().replace(/^(["'])(.*)\1$/u, "$2");
  const line = (described || text.slice(header.length).replace(/^#{1,6}[ \t]+/gmu, "")).replace(/\s+/gu, " ").trim();
  return line === "" ? null : clipText(line, SUMMARY_CHARS);
}

function layerOf({ layer: { slug, name, personal, level, writable, waits, belongs, notFor } }: Loaded): SharedLayer {
  return {
    name, slug, personal, level: writable ? level : "read", waits: waits || level === "suggest",
    ...(belongs ? { belongs } : {}), ...(notFor ? { notFor } : {}),
  };
}

function noteOf({ layer, files, revisions, notes }: Loaded, file: string): SharedNote {
  const about = notes![file];
  const by = about?.by ?? (about?.kind === "littledb" ? "LittleDB" : undefined);
  return {
    path: `${layer.slug}/${file}`, layer: layer.name, summary: summaryOf(files[file]!), version: revisions[file]!,
    ...(about ? { updatedAt: about.at } : {}), ...(by === undefined ? {} : { by }), ...(about?.waiting ? { waiting: true } : {}),
    content: files[file]!,
  };
}

const withoutText = ({ content: _content, ...note }: SharedNote): SharedNoteSummary => note;

export function createPersonNotes(
  transport: Transport, options: MemoryForPersonOptions, { offline, memoryEnvironment }: { offline?: boolean | undefined; memoryEnvironment?: string | undefined },
): PersonNotes {
  const { subject, person, personal = true, environment = memoryEnvironment } = options;
  const roles = parseMemoryRoles(options);
  if (typeof subject !== "string" || !subject.trim()) throw new TypeError("db.memory.forPerson needs a subject.");
  if (typeof person?.id !== "string" || !person.id.trim()) throw new TypeError("db.memory.forPerson needs the ID of the signed-in person.");
  if (!roles) throw new TypeError("db.memory.forPerson needs the person's roles, an array of names such as \"editor\". Pass [] for none.");
  if (environment !== undefined && !isMemoryEnvironmentName(environment)) {
    throw new TypeError(`db.memory.forPerson environment must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  const { id, name } = person;
  // The authenticated layer load still takes chat keys, including the verified person.
  const shared = copyGroups(options, "person");
  const request = {
    subject, roles, writable: true, notes: true,
    // LittleDB keeps a person's waiting changes by session, so two people never have the same one.
    session: `person-${sha256Hex(id).slice(0, 32)}`,
    // LittleDB skips a layer when one of its keys is missing, and a personal layer has the key `person`.
    keys: personal ? { ...shared, person: id } : shared,
    by: { id, ...(name ? { label: name } : {}) },
    ...(name ? { userLabel: name } : {}),
    ...(environment === undefined ? {} : { environment }),
  };

  /** Asks again on every call, so a role that was taken away counts at once. */
  async function load(): Promise<readonly Loaded[]> {
    if (offline) throw new LittleDBError("Shared notes need LittleDB. Set LITTLEDB_URL and LITTLEDB_API_KEY.", 0, "offline");
    const { layers, memoryEnv } = parsed(loadAnswer, await transport.request("POST", "/memory/layers/load", request));
    if (environment !== undefined && memoryEnv !== environment) {
      throw new LittleDBError(`LittleDB did not confirm the memory environment ${environment}.`, 502, "unexpected_response");
    }
    // An older LittleDB would also let a save replace what somebody else wrote in between.
    if (layers.some(({ notes }) => notes === undefined)) {
      throw new LittleDBError("Shared notes need a newer LittleDB.", 501, "unsupported");
    }
    return layers;
  }

  /** The layer and the file that a path names. */
  function find(layers: readonly Loaded[], path: string): { from: Loaded; file: string } | undefined {
    const from = layers.find(({ layer }) => path.startsWith(`${layer.slug}/`));
    return from && { from, file: path.slice(from.layer.slug.length + 1) };
  }

  const noteAt = (found: ReturnType<typeof find>) => found && Object.hasOwn(found.from.files, found.file) ? noteOf(found.from, found.file) : undefined;

  async function change(path: string, version: string | undefined, content?: string): Promise<SaveResult> {
    const layers = await load();
    const found = find(layers, path);
    if (!found || !found.file) {
      const slugs = layers.map(({ layer }) => layer.slug).join(", ");
      throw refused(slugs ? `Start the path with one of these layers: ${slugs}. For example ${layers[0]!.layer.slug}/checkout.md.` : "This person has no memory layer here.", 404);
    }
    const { from: { layer, lease }, file } = found;
    if (!layer.writable) throw refused(`This person can read ${layer.name}, and not change it.`, 403);
    const { status } = parsed(storeAnswer, await transport.request("POST", "/memory/store", {
      lease, subject, refuseChanged: true,
      created: content !== undefined && version === undefined ? { [file]: content } : {},
      updated: content !== undefined && version !== undefined ? { [file]: content } : {},
      deleted: content === undefined ? [file] : [],
      base: version === undefined ? {} : { [file]: version },
    }));
    return status === "changed" ? { status, note: noteAt(find(await load(), path)) ?? null } : { status };
  }

  return {
    async list({ words = "" } = {}) {
      const layers = await load();
      const wanted = words.toLowerCase().split(/\s+/u).filter(Boolean);
      const holds = ({ path, content }: SharedNote) => {
        const all = `${path}\n${content}`.toLowerCase();
        return wanted.every(word => all.includes(word));
      };
      return {
        layers: layers.map(layerOf),
        notes: layers.flatMap(from => Object.keys(from.files).map(file => noteOf(from, file))).filter(holds).map(withoutText)
          .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.path.localeCompare(b.path)),
      };
    },
    read: async path => noteAt(find(await load(), path)),
    save: ({ path, content, version }) => change(path, version, content),
    remove: ({ path, version }) => change(path, version),
  };
}
