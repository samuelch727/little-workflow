import type { HarnessTurnMemory, HarnessTurnMetadata, SnapshotCapabilityContext, SnapshotMemoryInstallation, SnapshotMemoryLayer } from "@little-stack/harness";
import { posix } from "node:path";
import { z } from "zod";
import type { LittleDBErrorHandler } from "./exporter.js";
import { LittleDBError, type Transport } from "./http.js";
import { createMemoryManager, type MemoryManageOptions, type MemoryManager } from "./memory-manage.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "./memory-environment.js";
import { parseMemoryRoles } from "./memory-roles.js";
import { clipText, memoryTurnKey, sha256Hex } from "./util.js";

/** person: an agent's change waits for a person. after: it goes live at once and is listed. none: it goes live. */
export type MemoryReview = "person" | "after" | "none";

export type MemoryStoreFile = {
  readonly path: string;
  readonly op: "put" | "delete";
  readonly revision: string | null;
};

/** The outcome of one writable memory's store in a turn. Paths are relative to harnessDir. */
export type MemoryStoreReceipt = {
  readonly sessionId: string;
  readonly layer: "org" | "user";
  readonly space: string;
  /** The LittleDB layer ID for an attached memory. */
  readonly layerId?: string;
  readonly harnessDir: string;
  readonly status: "saved" | "waiting" | "unchanged" | "not_saved";
  readonly change?: string;
  readonly files: readonly MemoryStoreFile[];
};

type Cursor = { readonly lease: string; readonly revisions: Readonly<Record<string, string>> };

type LoadOptionsLike<TExtraBody> = {
  readonly extraBody?: TExtraBody | undefined;
  readonly session: { readonly id: string };
  readonly turnId?: string | undefined;
};
type StoreOptionsLike<TExtraBody> = LoadOptionsLike<TExtraBody> & {
  readonly harnessDir?: string;
  readonly changes: {
    readonly created: Readonly<Record<string, Uint8Array>>;
    readonly updated: Readonly<Record<string, Uint8Array>>;
    readonly deleted: readonly string[];
  };
  readonly cursor?: unknown;
};
type StoreCheckOptions = StoreOptionsLike<unknown> & { readonly checkDocument?: true };

/** One memory as a turn or run loaded it. */
export type LoadedMemory = {
  readonly layer: "org" | "user";
  readonly space: string;
  readonly description: string | undefined;
  readonly files: Readonly<Record<string, string>>;
  /** What the trace records: exactly these revisions. Undefined offline or from the last known copy. */
  readonly snapshot: string | undefined;
};

/** A person's memory as your app shows it to them (`db.memory.handler`, `GET`). */
export type PersonMemory = {
  readonly spaces: readonly {
    readonly space: string;
    readonly description: string | null;
    readonly files: readonly { readonly path: string; readonly summary: string | null; readonly content: string; readonly updatedAt: string | null }[];
  }[];
};

export type ManagedMemoryIdentity = {
  readonly agent: string;
  readonly scope: "production" | `branch:${string}`;
  readonly person: "end-user-token" | "anonymous" | "tester" | "automation" | "unknown";
};

export type AttachedMemoryOptions = {
  readonly subject: string;
  readonly session: string;
  /** The authorized values from your backend, including person and org when applicable. */
  readonly keys: Readonly<Record<string, string>>;
  /** Verified backend roles for this turn. Managed loads also require a runner proof. */
  readonly roles?: readonly string[];
  readonly userLabel?: string;
  readonly managed?: ManagedMemoryIdentity;
  readonly writable?: boolean;
  readonly listBytes?: number;
  /** Opt in using the reserved Harness turn and the tracer's ID for that exact turn. */
  readonly scanTurn?: { readonly turnId: string; readonly traceId: string };
  readonly onStore?: (receipt: MemoryStoreReceipt) => void | Promise<void>;
};

export type SnapshotAttachedMemoryOptions = Readonly<{
  policy: SnapshotMemoryInstallation["policy"];
  layers: readonly SnapshotMemoryLayer[];
  /** Resolve authorized attachment keys on the host for this request. */
  requestForTurn(context: SnapshotCapabilityContext): Promise<Pick<AttachedMemoryOptions, "subject" | "keys"> & {
    managed: ManagedMemoryIdentity;
  }>;
}>;

export type AttachedMemoryLayer = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly personal: boolean;
  readonly folder: string;
  readonly writable: boolean;
  /** Opaque reference returned by LittleDB for equality comparisons. */
  readonly copy?: string;
};

export type AttachedMemoryOption = {
  readonly harnessDir: string;
  readonly description?: string;
  readonly canWrite: (context: { extraBody?: unknown }) => boolean | Promise<boolean>;
  readonly savePolicy?: { readonly waits: boolean; readonly pinsWait: boolean };
  readonly maxIndexBytes?: number;
  readonly maxPinned?: number;
  readonly maxPinnedBytes?: number;
  readonly pins?: readonly { path: string; by?: string | undefined; at?: number | undefined }[];
  readonly guide?: string;
  readonly backend: {
    readonly includeTurnId: true;
    readonly load: (options: LoadOptionsLike<unknown>) => Promise<{
      files: Record<string, string>;
      cursor: object;
      index?: readonly string[];
    }>;
    readonly checkPins?: (options: StoreCheckOptions) => Promise<string | undefined>;
    readonly store: (options: StoreOptionsLike<unknown>) => Promise<void>;
  };
};

export type AttachedMemoryResult = {
  readonly memory: readonly AttachedMemoryOption[];
  readonly layers: readonly AttachedMemoryLayer[];
  /** The current attachment count. Undefined when the load failed or the server omitted it. */
  readonly attachments: number | undefined;
  /** Call after the successful turn is committed and its trace has been flushed. */
  readonly completeScanTurn?: (traceId: string, signal?: AbortSignal, stillCurrent?: () => boolean) => Promise<"accepted" | "pending" | "refused">;
};

export type MemoryHandlerOptions = {
  /** Your session check: the person asking, or `null` to refuse with 401. */
  readonly authorize: (request: Request) => { readonly user: string; readonly org?: string | undefined } | null | undefined | Promise<{ readonly user: string; readonly org?: string | undefined } | null | undefined>;
};

export type MemoryPurgeStatus = { purgePending?: true };
type MemoryForgetResult = MemoryPurgeStatus & { files: number };

type LayerTurn<TExtraBody> = { readonly session: { readonly id: string }; readonly extraBody?: TExtraBody | undefined };

export type LayersMemoryOptions<TExtraBody = unknown> = {
  /** The agent whose layers to read. Defaults to the subject set by db.managedHarness turnOptions. */
  readonly subject?: string;
  /** Overrides LITTLEDB_MEMORY_ENV for these layers. Omit both to use production. */
  readonly environment?: string | undefined;
  /** Return memory keys your backend has authorized for this conversation. */
  readonly keys?: (turn: LayerTurn<TExtraBody>) => Record<string, string | null | undefined>
    | null | undefined | Promise<Record<string, string | null | undefined> | null | undefined>;
  /** Resolve roles from authenticated backend state each turn. Return [] for no roles. */
  readonly roles?: (turn: LayerTurn<TExtraBody>) => readonly string[] | Promise<readonly string[]>;
  /** The display name of the person in this turn. */
  readonly name?: (turn: LayerTurn<TExtraBody>) => string | null | undefined;
  /** Can narrow writes to read-only. LittleDB decides the permission of each layer. */
  readonly canWrite?: (turn: LayerTurn<TExtraBody>) => boolean | Promise<boolean>;
  readonly listBytes?: number;
  readonly onStore?: AttachedMemoryOptions["onStore"];
};

const READ_LAYERS = Symbol.for("@little-stack/littledb/memory-layers");
const REQUIRES_TURN_SUBJECT = Symbol.for("@little-stack/littledb/memory-layers-requires-turn-subject");
const MISSING_LAYER_SUBJECT = Symbol("missing memory layers subject");

export type LayersMemory<TExtraBody = unknown> = HarnessTurnMemory<TExtraBody> & {
  readonly [READ_LAYERS]: (turn: LayerTurn<TExtraBody>) => Promise<{
    loaded: readonly LoadedMemory[];
    warnings?: readonly string[] | undefined;
  }>;
};

export type ManagedMemory = {
  /** Resolve LittleDB's authorized layers each time the harness starts a turn. */
  layers<TExtraBody = unknown>(options: LayersMemoryOptions<TExtraBody>): LayersMemory<TExtraBody>;
  /** Load the authorized attached layers for a single chat turn. */
  attached(options: AttachedMemoryOptions): Promise<AttachedMemoryResult>;
  /** An owner-installed, online-only adapter for a snapshot's read-only attached layers. */
  snapshotAttached(options: SnapshotAttachedMemoryOptions): SnapshotMemoryInstallation;
  /**
   * A Fetch handler for your backend, so a person sees and forgets their own memory without the
   * key: `GET` lists it, `DELETE ?space=&path=` forgets a file, `DELETE ?all=true` forgets everything.
   * Forget-all returns `202` with `purgePending: true` while history is still being removed.
   */
  handler(options: MemoryHandlerOptions): (request: Request) => Promise<Response>;
  /**
   * Forget everything a person's memory holds, in every person space (when they delete their account).
   * `purgePending` means its history is still being removed.
   */
  forgetUser(options: { readonly user: string; readonly org?: string | undefined }): Promise<MemoryForgetResult>;
  /**
   * Every memory layer, for a page your app builds: list layers, read, save and remove notes, people's
   * own notes included. Server only. The project key needs the `memory` permission.
   */
  manage(options?: MemoryManageOptions): MemoryManager;
};

// --- What the tracer and the memory share -------------------------------------------------------

export type MemoryLoadLink = {
  readonly layer: "org" | "user";
  readonly space: string;
  readonly spaceId?: string | undefined;
  readonly memoryEnv?: string | undefined;
  readonly snapshot?: string | undefined;
  readonly review?: MemoryReview | undefined;
  readonly writable: boolean;
  readonly files: number;
  /** Each loaded file's revision, by its path in the memory: which version a step read. */
  readonly revisions?: Readonly<Record<string, string>> | undefined;
  /** Loaded from the last known copy or offline, not from LittleDB. */
  readonly fallback?: "last_known" | "empty" | "offline" | undefined;
};

export type MemoryStoreLink = {
  readonly space: string;
  readonly spaceId?: string;
  readonly status: "saved" | "waiting" | "unchanged" | "not_saved";
  readonly change?: string | undefined;
};

type MemoryLinkSession = string | readonly [sessionId: string, turnId: string];

/**
 * One client's tracers and memories, joined by session: the tracer says which harness, trace and
 * message a turn is, so a store can say where a memory came from; the memory says which
 * revisions a turn loaded and what its store did, so the trace can show it.
 */
export type MemoryLinks = {
  turn(session: MemoryLinkSession, turn: { readonly subject?: string; readonly traceId?: string; readonly said?: string }): void;
  turnOf(session: MemoryLinkSession): { readonly subject?: string; readonly traceId?: string; readonly said?: string } | undefined;
  loaded(session: MemoryLinkSession, harnessDir: string, link: MemoryLoadLink): void;
  loadOf(session: MemoryLinkSession, harnessDir: string): MemoryLoadLink | undefined;
  stored(session: MemoryLinkSession, harnessDir: string, link: MemoryStoreLink): void;
  storeOf(session: MemoryLinkSession, harnessDir: string): MemoryStoreLink | undefined;
  /** The memories the session's turns loaded, by folder: where a step's paths belong. */
  loadsOf(session: MemoryLinkSession): readonly { readonly harnessDir: string; readonly link: MemoryLoadLink }[];
  /** A step (its span) wrote or deleted a memory file, so the store can say which step each change came from. */
  wrote(session: MemoryLinkSession, harnessDir: string, path: string, spanId: string): void;
  /** The steps that changed this memory's files since its last store, by path; taking them clears them. */
  takeSteps(session: MemoryLinkSession, harnessDir: string): Record<string, string>;
  warn?(turn: MemoryLinkSession, warnings: readonly string[]): void;
  warningsOf?(turn: MemoryLinkSession): readonly string[] | undefined;
};

const MAX_LINKS = 10_000;

function bounded<V>(limit = MAX_LINKS): { get(key: string): V | undefined; set(key: string, value: V): void } {
  const map = new Map<string, V>();
  return {
    get: (key) => map.get(key),
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
  };
}

export function createMemoryLinks(): MemoryLinks {
  const turns = bounded<{ subject?: string; traceId?: string; said?: string }>();
  const loads = bounded<MemoryLoadLink>();
  const stores = bounded<MemoryStoreLink>();
  const dirs = bounded<string[]>();
  const steps = bounded<Record<string, string>>();
  const warnings = bounded<readonly string[]>();
  const key = (session: MemoryLinkSession, harnessDir: string) => JSON.stringify([session, harnessDir]);
  return {
    turn(session, turn) {
      const id = JSON.stringify(session);
      turns.set(id, { ...turns.get(id), ...turn });
    },
    turnOf: (session) => turns.get(JSON.stringify(session)),
    loaded(session, harnessDir, link) {
      loads.set(key(session, harnessDir), link);
      const id = JSON.stringify(session);
      const known = dirs.get(id) ?? [];
      dirs.set(id, known.includes(harnessDir) ? known : [...known, harnessDir]);
    },
    loadOf: (session, harnessDir) => loads.get(key(session, harnessDir)),
    stored: (session, harnessDir, link) => stores.set(key(session, harnessDir), link),
    storeOf: (session, harnessDir) => stores.get(key(session, harnessDir)),
    loadsOf: (session) =>
      (dirs.get(JSON.stringify(session)) ?? []).flatMap((harnessDir) => {
        const link = loads.get(key(session, harnessDir));
        return link === undefined ? [] : [{ harnessDir, link }];
      }),
    wrote(session, harnessDir, path, spanId) {
      const id = key(session, harnessDir);
      steps.set(id, { ...steps.get(id), [path]: spanId });
    },
    takeSteps(session, harnessDir) {
      const id = key(session, harnessDir);
      const taken = steps.get(id) ?? {};
      steps.set(id, {});
      return taken;
    },
    warn(turn, messages) {
      const id = JSON.stringify(turn);
      warnings.set(id, [...new Set([...(warnings.get(id) ?? []), ...messages])].slice(0, MAX_ATTACHED_LAYERS));
    },
    warningsOf: (turn) => warnings.get(JSON.stringify(turn)),
  };
}

// --- Seeds -------------------------------------------------------------------------------------

const decoder = new TextDecoder();
const DEFAULT_MEMORY_MAX_INDEX_BYTES = 8000;

export type ManagedMemoryDependencies = {
  readonly transport: Transport;
  readonly onError: LittleDBErrorHandler;
  readonly links: MemoryLinks;
  readonly offline?: boolean;
  readonly memoryEnvironment?: string | undefined;
};

type StoreAnswer = {
  status: "saved" | "waiting" | "unchanged";
  change?: string;
  revisions?: readonly (Omit<MemoryStoreFile, "op"> & { op?: MemoryStoreFile["op"] })[];
};

type HeldMemory = {
  sessionId: string;
  files: Record<string, string>;
  revisions: Record<string, string>;
  snapshot: string;
};

type HeldAttachedMemory = HeldMemory & { readonly copy?: string };

function completeFiles(
  answer: Pick<AttachedLoad, "since" | "files" | "revisions">,
  held: HeldMemory | undefined,
  mayReuse?: (revision: string) => boolean,
) {
  if (answer.since === undefined) return answer.files;
  if (held === undefined || answer.since !== held.snapshot) return undefined;
  const files: [string, string][] = [];
  for (const [path, revision] of Object.entries(answer.revisions)) {
    const source = Object.hasOwn(answer.files, path) ? answer.files : held.files;
    if (source === held.files && (held.revisions[path] !== revision || mayReuse?.(revision) === false)) return undefined;
    if (!Object.hasOwn(source, path) || typeof source[path] !== "string") return undefined;
    files.push([path, source[path]]);
  }
  return Object.fromEntries(files);
}

const MAX_ATTACHED_LAYERS = 8;
const MAX_SCAN_LEASE_LENGTH = 8_000;
const SCAN_RETRY_DELAYS = [2_000, 10_000];

function waitForScanRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
}
const MAX_ATTACHED_CACHE_BYTES = 16 * 1024 * 1024;
const ATTACHED_COPY_REFERENCE = /^[A-Za-z0-9_-]{1,200}$/u;
const ATTACHED_HTTP_ERROR_CODES = new Set([
  "bad_request", "bad_lease", "invalid", "unauthenticated", "unauthorized", "forbidden", "not_found",
  "conflict", "lease_expired", "unprocessable", "rate_limited", "internal", "unavailable",
]);

const PIN_CAPACITY_MESSAGE = "This layer keeps at most eight memories and 4,000 bytes always in view, and this would pass it. Unpin another memory first, or save this one without `pinned: true`.";
const DOCUMENT_UNAVAILABLE = "The document could not be verified. Try saving again shortly.";
const documentRefusals = [
  [400, "invalid", "document_invalid", "Use one document line with a littledb-file reference in the memory's frontmatter."],
  [409, "conflict", "document_not_in_chat", "That file is not in this chat. Keep a file the person sent here, or ask them to send it again."],
  [409, "conflict", "document_changed", "The document or its memory changed. Load the memory again and retry the save."],
  [503, "unavailable", "document_unavailable", DOCUMENT_UNAVAILABLE],
] as const;
const storeCheckAnswer = z.strictObject({ status: z.literal("unchanged"), revisions: z.tuple([]) });

function isPinCapacityRefusal(failure: unknown): boolean {
  return failure instanceof LittleDBError && failure.status === 409 && failure.code === "conflict" &&
    Array.isArray(failure.details) && failure.details.some(detail =>
      detail?.path === "pinned" && detail?.message === "pin_capacity");
}

function documentRefusal(failure: unknown): string {
  if (failure instanceof LittleDBError && Array.isArray(failure.details)) {
    const details = failure.details;
    const refusal = documentRefusals.find(([status, code, reason]) =>
      failure.status === status && failure.code === code &&
      details.some(detail => detail?.path === "document" && detail?.message === reason));
    if (refusal) return refusal[3];
  }
  return DOCUMENT_UNAVAILABLE;
}

function attachedRequestError(message: string, failure: unknown): LittleDBError {
  // The transport's error can carry response text and an arbitrary code or cause.
  if (failure instanceof LittleDBError) {
    const { status, code } = failure;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      const errorClass = ATTACHED_HTTP_ERROR_CODES.has(code) ? code : `http_${status}`;
      return new LittleDBError(`${message} (HTTP ${status}, ${errorClass})`, status, errorClass);
    }
    if (status === 0 && (code === "network" || code === "timeout")) {
      return new LittleDBError(`${message} (${code})`, status, code);
    }
  }
  return new LittleDBError(message, 0, "unknown_error");
}

const relativeMemoryPath = z.string().refine((file) =>
  !/[\\\u0000-\u001f\u007f]/u.test(file) && file.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
);
const strings = z.record(relativeMemoryPath, z.string());
const attachedAnswer = z.object({
  attachments: z.number().int().min(0).max(MAX_ATTACHED_LAYERS).optional(),
  memoryEnv: z.unknown().optional(),
  skipped: z.unknown().optional(),
  layers: z.array(z.object({
    layer: z.object({
      id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/u),
      slug: z.string(),
      name: z.string(),
      personal: z.boolean(),
      folder: z.string().refine((folder) =>
        folder.startsWith("/persistent/") && !folder.endsWith("/") &&
        posix.normalize(folder) === folder && !/[\\\p{Cc}]/u.test(folder),
      ),
      writable: z.boolean(),
      level: z.enum(["read", "suggest", "write"]).optional(),
      waits: z.boolean().optional(),
      pinsWait: z.boolean().optional(),
      review: z.enum(["person", "after", "none"]).optional(),
      sharedBy: z.string().optional(),
      belongs: z.string().max(2000).optional(),
      notFor: z.string().max(2000).optional(),
      belongsShort: z.string().optional(),
      notForShort: z.string().optional(),
      examples: z.array(z.object({ text: z.string(), belongs: z.boolean() })).optional(),
      copy: z.unknown().optional(),
      receipt: z.unknown().optional(),
    }).refine(layer => layer.level !== "read" || !layer.writable),
    // A misplaced reference must not be mistaken for a legacy response.
    copy: z.unknown().optional(),
    files: strings,
    revisions: strings,
    snapshot: z.string().min(1),
    lease: z.string().min(1),
    leaseExpiresAt: z.string().optional(),
    since: z.string().optional(),
    listing: z.object({ order: z.array(z.string()), bytes: z.number().int().positive() }).optional(),
    pins: z.object({
      maxPinned: z.number().int().nonnegative(),
      maxPinnedBytes: z.number().int().nonnegative(),
      files: z.array(z.object({ path: relativeMemoryPath, by: z.string().optional(), at: z.number().optional() })),
    }).optional(),
  })).max(MAX_ATTACHED_LAYERS),
});

// Match the managed memory warning projection, including the exact public ID shape.
const refusedProductionRead = z.object({
  layer: z.string().regex(/^msp_[0-9abcdefghjkmnpqrstvwxyz]{26}$/u),
  reason: z.literal("production_read_refused"),
});

type LayerLoadResult = AttachedMemoryResult & { warnings?: readonly string[] | undefined };

type AttachedAnswer = z.infer<typeof attachedAnswer>;
type AttachedLoad = AttachedAnswer["layers"][number];
type StoreSpec = {
  readonly layer: "org" | "user";
  readonly layerId: string;
  readonly space: string;
  readonly harnessDir: string;
  readonly onStore: AttachedMemoryOptions["onStore"];
};

function attachedCachePartition(scope: string, keys: Record<string, string>) {
  // Before a response arrives, the SDK only knows the input. Keep snapshot offers
  // partitioned by every supplied key and by the implicit org.
  const values = [...new Set([...Object.keys(keys), "org"])].sort().map((key) => [key, keys[key] ?? "default"]);
  return sha256Hex(JSON.stringify([scope, values]));
}

function attachedGuide(layer: AttachedLoad["layer"]): string {
  const guidance = [layer.belongs && `For: ${layer.belongs}`, layer.notFor && `Not for: ${layer.notFor}`].filter(Boolean);
  const examples = (layer.examples ?? []).slice(0, 12).map(({ text, belongs }) => `- ${belongs ? "Belongs" : "Does not belong"}: ${text}`);
  const ruleText = guidance.join("\n\n");
  // Give every example room for its label and an excerpt while keeping both full rules.
  if (examples.length === 0) return ruleText;
  const heading = ruleText ? `${ruleText}\n\nExamples:\n` : "Examples:\n";
  const full = heading + examples.join("\n");
  if (full.length <= 6000) return full;
  const exampleChars = Math.floor((6000 - heading.length - examples.length + 1) / examples.length);
  return heading + examples.map((example) => clipText(example, exampleChars)).join("\n");
}

function compatibleFiles(files: Record<string, string>, revisions: Record<string, string>) {
  const paths = Object.keys(files);
  return paths.length === Object.keys(revisions).length && paths.every((path) => {
    if (!Object.hasOwn(revisions, path)) return false;
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
      if (Object.hasOwn(files, parent)) return false;
    }
    return true;
  });
}

function createAttachedCache() {
  const entries = new Map<string, { held: HeldAttachedMemory; bytes: number }>();
  let total = 0;
  return {
    get: (key: string) => entries.get(key)?.held,
    set(key: string, held: HeldAttachedMemory) {
      // Count UTF-16 code units conservatively, including the additional revision map.
      const bytes = Object.entries(held.files).reduce((size, [path, content]) =>
        size + (path.length * 2 + content.length + held.revisions[path]!.length) * 2, 0);
      total -= entries.get(key)?.bytes ?? 0;
      entries.delete(key);
      entries.set(key, { held, bytes });
      total += bytes;
      while (total > MAX_ATTACHED_CACHE_BYTES || entries.size > 64) {
        const oldest = entries.keys().next().value!;
        total -= entries.get(oldest)!.bytes;
        entries.delete(oldest);
      }
    },
  };
}

function attemptedFiles(changes: StoreOptionsLike<unknown>["changes"]): MemoryStoreFile[] {
  return [
    ...[...Object.keys(changes.created), ...Object.keys(changes.updated)].map((path) => ({ path, op: "put" as const, revision: null })),
    ...changes.deleted.map((path) => ({ path, op: "delete" as const, revision: null })),
  ];
}

function checkKey(value: string, what: string): string {
  if (value.length === 0 || value.length > 200 || value.includes("/") || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`db.memory: ${what} must be 1 to 200 characters with no "/" or control characters.`);
  }
  return value;
}

function subjectFromTurnMetadata(metadata: HarnessTurnMetadata | undefined): string | undefined {
  const managed = metadata?.littledb;
  if (managed === null || typeof managed !== "object" || !("subject" in managed)) return undefined;
  return typeof managed.subject === "string" && managed.subject.trim() ? managed.subject : undefined;
}

export function createManagedMemory(deps: ManagedMemoryDependencies): ManagedMemory {
  const attachedCache = createAttachedCache();
  const knownAttachedLayers = bounded<ReadonlySet<string>>(64);

  async function request<T>(method: "GET" | "POST" | "DELETE", path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const options = signal === undefined ? undefined : { signal };
    try {
      return await deps.transport.request<T>(method, path, body, options);
    } catch (error) {
      if (signal?.aborted || !(error instanceof LittleDBError) || !error.retryable) throw error;
      return await deps.transport.request<T>(method, path, body, options);
    }
  }

  function reportAttachedError(
    operation: "memory.attached" | "memory.store" | "memory.onStore",
    failure: unknown,
    layerId?: string,
  ) {
    const error = failure === MISSING_LAYER_SUBJECT
      ? new Error("db.memory.layers has no subject. Pass subject, or put a db.managedHarness turnOptions on the same harness.")
      : operation === "memory.onStore"
        ? new Error(`Attached memory ${layerId}: store callback failed.`)
        : attachedRequestError(layerId === undefined ? "Could not load attached memory." : `Attached memory ${layerId}: store failed.`, failure);
    try {
      deps.onError(error, { operation });
    } catch {
      // Diagnostics must leave the turn alone.
    }
    return error;
  }

  async function attached(
    options: AttachedMemoryOptions,
    pinnedLayers?: readonly SnapshotMemoryLayer[],
    signal?: AbortSignal,
    environment?: string,
  ): Promise<LayerLoadResult> {
    const none = { memory: [], layers: [], attachments: undefined };
    if (deps.offline) return none;
    const { subject, session, userLabel, onStore } = options;
    const roles = parseMemoryRoles(options);
    if (roles === null) {
      reportAttachedError("memory.attached", new TypeError("Invalid memory roles."));
      return none;
    }
    const managed = options.managed === undefined ? undefined : {
      agent: options.managed.agent, scope: options.managed.scope, person: options.managed.person,
    };
    const keys = Object.fromEntries(Object.entries(options.keys).filter(([name]) => name !== "agent" && name !== "scope"));
    const by = managed === undefined && Object.hasOwn(keys, "person")
      ? { id: keys.person!, ...(userLabel === undefined ? {} : { label: userLabel }) }
      : undefined;
    const listBytes = options.listBytes ?? DEFAULT_MEMORY_MAX_INDEX_BYTES;
    const writable = options.writable ?? true;
    const scanTurn = pinnedLayers === undefined && writable && (environment === undefined || environment === "production") ? options.scanTurn : undefined;
    // A change of roles must never offer a previous turn's snapshots.
    const scope = sha256Hex(JSON.stringify([subject, managed?.agent, managed?.scope, environment, roles]));
    const partition = attachedCachePartition(scope, keys);
    const cacheKey = (id: string) => `${partition}:${id}`;
    // Keep the exact entries that went on the wire, even if another load finishes while this
    // request is in flight. A returned delta can use only the copy we offered for that layer.
    const offered = new Map<string, HeldAttachedMemory>();
    for (const id of pinnedLayers === undefined ? (knownAttachedLayers.get(scope) ?? []) : []) {
      const held = attachedCache.get(cacheKey(id));
      if (held !== undefined) offered.set(id, held);
    }
    const input = {
      subject, session, keys, writable,
      ...(roles === undefined ? {} : { roles }),
      ...(scanTurn === undefined ? {} : { traceId: scanTurn.traceId }),
      ...(environment === undefined ? {} : { environment }),
      ...(userLabel === undefined ? {} : { userLabel }),
      ...(managed === undefined ? {} : { managed }),
      ...(by === undefined ? {} : { by }),
      list: { bytes: listBytes },
    };
    async function fetchLayers(have: typeof offered | undefined) {
      const json = await request<unknown>("POST", "/memory/layers/load", {
        ...input,
        ...(have?.size ? { have: Object.fromEntries([...have].map(([id, held]) => [id, held.snapshot])) } : {}),
      }, signal);
      const parsed = attachedAnswer.safeParse(json);
      if (!parsed.success) throw new Error("Invalid attached memory response.");
      const { layers, attachments, memoryEnv, skipped } = parsed.data;
      if (environment !== undefined && memoryEnv !== environment) {
        throw new Error("LittleDB did not confirm the requested memory environment.");
      }
      if (pinnedLayers !== undefined && (layers.length !== pinnedLayers.length ||
          layers.some(({ layer }, i) => layer.id !== pinnedLayers[i]?.id || layer.folder !== pinnedLayers[i]?.harnessDir || layer.writable))) {
        throw new Error("The authorized attached memory layers changed or were not read-only.");
      }
      if ((attachments !== undefined && attachments < layers.length) ||
        new Set(layers.map(({ layer }) => layer.id)).size !== layers.length ||
        layers.some(({ layer }, index) => layers.slice(0, index).some(({ layer: other }) =>
          layer.folder === other.folder || layer.folder.startsWith(`${other.folder}/`) || other.folder.startsWith(`${layer.folder}/`),
        ))) throw new Error("Invalid attached memory layers.");
      return {
        attachments,
        skipped,
        layers: layers.map((entry) => {
          const { copy: reference } = entry.layer;
          const misplaced = entry.copy !== undefined;
          const copy = !misplaced && typeof reference === "string" && ATTACHED_COPY_REFERENCE.test(reference)
            ? reference : undefined;
          // An invalid reference cannot take the legacy path. For valid and legacy
          // responses alike, completeFiles also checks the exact offered snapshot.
          const cacheable = !misplaced && (reference === undefined || copy !== undefined);
          const previous = have?.get(entry.layer.id);
          const held = cacheable && previous?.copy === copy ? previous : undefined;
          // Waiting edits are always sent in full. Never complete a delta with another chat's
          // waiting edits, even if the response unexpectedly references one of them.
          const liveOnly = held === undefined || held.sessionId === session ? undefined
            : (revision: string) => revision.startsWith("mrev_");
          const files = completeFiles(entry, held, liveOnly);
          const complete = files !== undefined && compatibleFiles(files, entry.revisions);
          return { entry, copy, cacheable, files: complete ? files : undefined };
        }),
      };
    }

    try {
      let answer = await fetchLayers(pinnedLayers === undefined ? offered : undefined);
      if (pinnedLayers === undefined && answer.layers.some(({ files }) => files === undefined))
        answer = await fetchLayers(undefined);
      if (answer.layers.some(({ files }) => files === undefined)) throw new Error("Incomplete attached memory response.");
      const memory: AttachedMemoryOption[] = [];
      const layers: AttachedMemoryLayer[] = [];
      const loadedIds = new Set<string>();
      const scanLeases = new Map<string, number>();
      let mountedTurn: { id: string | undefined } | undefined;
      for (const { entry, copy, cacheable, files } of answer.layers) {
        const { layer, listing, revisions, snapshot, lease, pins } = entry;
        const { id, slug, name, personal, folder } = layer;
        const canWrite = writable && layer.writable;
        const content = files!;
        loadedIds.add(id);
        if (cacheable && pinnedLayers === undefined) {
          attachedCache.set(cacheKey(id), { sessionId: session, files: content, revisions, snapshot, ...(copy === undefined ? {} : { copy }) });
        }
        const description = [
          layer.sharedBy ? `${name}${/[.!?]$/u.test(name) ? "" : "."} ${layer.sharedBy}` : name,
          layer.belongsShort && `For: ${layer.belongsShort}`,
          layer.notForShort && `Not for: ${layer.notForShort}`,
        ].filter(Boolean).join("\n");
        const guide = attachedGuide(layer);
        const spec: StoreSpec = {
          layer: personal ? "user" : "org", space: slug, harnessDir: folder, layerId: id, onStore,
        };
        const cursor = {};
        let loaded = false;
        const belongsToTurn = ({ session: mounted, turnId }: LoadOptionsLike<unknown>) =>
          mounted.id === session && (scanTurn === undefined || scanTurn.turnId === turnId) &&
          (mountedTurn === undefined || mountedTurn.id === turnId);
        memory.push({
          harnessDir: folder,
          description,
          canWrite: () => canWrite,
          // Only the current load describes review. Older loads have review and personal.
          ...(canWrite ? { savePolicy: {
            waits: layer.level === "suggest" || (layer.waits ?? (!personal && layer.review === "person")),
            pinsWait: layer.pinsWait ?? !personal,
          } } : {}),
          maxIndexBytes: listing?.bytes ?? listBytes,
          pins: pins?.files ?? [],
          ...(pins === undefined ? {} : { maxPinned: pins.maxPinned, maxPinnedBytes: pins.maxPinnedBytes }),
          ...(guide === "" ? {} : { guide }),
          backend: {
            includeTurnId: true,
            async load(context) {
              if (!belongsToTurn(context) || loaded) throw new Error("An attached memory option is for one turn.");
              mountedTurn = { id: context.turnId };
              loaded = true;
              if (scanTurn && layer.receipt === true && canWrite && !personal && copy !== undefined && lease.length <= MAX_SCAN_LEASE_LENGTH) {
                scanLeases.set(lease, entry.leaseExpiresAt === undefined ? NaN : Date.parse(entry.leaseExpiresAt));
              }
              if (context.turnId !== undefined) {
                deps.links.loaded(memoryTurnKey(session, context.turnId), folder, {
                  layer: spec.layer, space: slug, spaceId: id, snapshot, review: layer.review,
                  ...(environment === undefined ? {} : { memoryEnv: environment }),
                  writable: canWrite, files: Object.keys(content).length, revisions,
                });
              }
              return { files: { ...content }, cursor, ...(listing === undefined ? {} : { index: [...listing.order] }) };
            },
            ...(canWrite ? {
              async checkPins(context: StoreCheckOptions) {
                if (!context.checkDocument && pins === undefined) return;
                if (!belongsToTurn(context) || !loaded || context.cursor !== cursor || context.harnessDir !== folder) {
                  throw new Error("An attached memory check needs its own turn and cursor.");
                }
                try {
                  await sendStore(spec, context, { lease, revisions }, [], undefined, context.checkDocument ? "document" : "pins");
                } catch (failure) {
                  if (isPinCapacityRefusal(failure)) return PIN_CAPACITY_MESSAGE;
                  if (context.checkDocument) return documentRefusal(failure);
                  // Other pin-only failures take the existing end-of-turn path.
                }
              },
            } : {}),
            async store(context) {
              if (!canWrite) return;
              if (!belongsToTurn(context) || !loaded || context.cursor !== cursor ||
                (context.harnessDir !== undefined && context.harnessDir !== folder)) {
                throw new Error("An attached memory store needs its own turn and cursor.");
              }
              const linkSession = context.turnId === undefined ? undefined : memoryTurnKey(session, context.turnId);
              try {
                await store(spec, context, { lease, revisions }, linkSession);
              } catch (error) {
                throw reportAttachedError("memory.store", error, id);
              }
            },
          },
        });
        layers.push({ id, slug, name, personal, folder, writable: canWrite, ...(copy === undefined ? {} : { copy }) });
      }
      if (pinnedLayers !== undefined) return { memory, layers, attachments: answer.attachments };
      if (answer.attachments !== 0) {
        // A layer without a key in this chat is absent from the response. Retain its ID
        // for other chats that have a snapshot in their partition.
        for (const id of knownAttachedLayers.get(scope) ?? []) {
          if (loadedIds.size >= MAX_ATTACHED_LAYERS) break;
          loadedIds.add(id);
        }
      }
      knownAttachedLayers.set(scope, loadedIds);
      const warnings = environment === undefined || !Array.isArray(answer.skipped) || answer.skipped.length > MAX_ATTACHED_LAYERS
        ? [] : answer.skipped.flatMap((entry) => {
          const parsed = refusedProductionRead.safeParse(entry);
          return parsed.success
            ? [`Memory layer ${parsed.data.layer} could not read production in environment ${environment}.`]
            : [];
        });
      let submitted: ReturnType<NonNullable<AttachedMemoryResult["completeScanTurn"]>> | undefined;
      const completeScanTurn: AttachedMemoryResult["completeScanTurn"] = scanTurn === undefined ? undefined :
        (traceId, signal, stillCurrent) => {
          if (traceId !== scanTurn.traceId || mountedTurn?.id !== scanTurn.turnId || scanLeases.size === 0 || signal?.aborted) {
            return Promise.resolve("refused");
          }
          return submitted ??= (async () => {
            const leases = [...scanLeases.keys()];
            const deadlines = [...scanLeases.values()];
            const expiry = Math.min(...deadlines.filter(Number.isFinite));
            const retryKnown = deadlines.every(Number.isFinite);
            for (let attempt = 0; ; attempt++) {
              if (signal?.aborted || stillCurrent?.() === false || Date.now() >= expiry) return "refused";
              let result: { status?: unknown };
              try {
                result = await deps.transport.request("POST", "/memory/turn", { leases }, {
                  ...(signal === undefined ? {} : { signal }), timeoutMs: Math.min(5_000, expiry - Date.now()),
                });
              } catch { return "refused"; }
              if (result?.status !== "pending") return result?.status === "accepted" ? "accepted" : "refused";
              const delay = SCAN_RETRY_DELAYS[attempt];
              if (delay === undefined || !retryKnown || Date.now() + delay >= expiry) return "pending";
              await waitForScanRetry(delay, signal);
            }
          })();
        };
      return { memory, layers, attachments: answer.attachments, ...(warnings.length === 0 ? {} : { warnings: [...new Set(warnings)] }),
        ...(completeScanTurn === undefined ? {} : { completeScanTurn }) };
    } catch (error) {
      if (pinnedLayers !== undefined) throw new Error("The authorized attached memory view is unavailable.");
      reportAttachedError("memory.attached", error);
      return none;
    }
  }

  function snapshotAttached(options: SnapshotAttachedMemoryOptions): SnapshotMemoryInstallation {
    const layers = Object.freeze(options.layers.map(layer => Object.freeze({ ...layer })));
    const requestForTurn = options.requestForTurn;
    return Object.freeze({
      policy: options.policy,
      layers,
      async load(context: SnapshotCapabilityContext, turnId: string) {
        const allowed = await requestForTurn(context);
        context.signal?.throwIfAborted();
        const result = await attached({
          subject: allowed.subject,
          keys: allowed.keys,
          managed: allowed.managed,
          session: context.sessionId,
          writable: false,
          listBytes: Math.max(...layers.map(layer => layer.maxIndexBytes)),
        }, layers);
        if (result.layers.length !== layers.length) throw new Error("Snapshot memory requires an authorized online view.");
        const session = { id: context.sessionId };
        return Promise.all(result.memory.map(async (mount, i) => {
          const layer = layers[i]!;
          const { files, index } = await mount.backend.load({ session, turnId });
          const link = deps.links.loadOf(memoryTurnKey(context.sessionId, turnId), layer.harnessDir);
          if (link?.snapshot === undefined || link.spaceId !== layer.id || link.writable)
            throw new Error("The attached memory view has no read-only revision receipt.");
          return {
            id: layer.id,
            harnessDir: layer.harnessDir,
            receipt: sha256Hex(JSON.stringify([link.snapshot, Object.entries(link.revisions ?? {}).sort(), index])),
            files,
            ...(index === undefined ? {} : { index }),
            ...(mount.pins === undefined ? {} : { pins: mount.pins }),
            ...(mount.maxPinned === undefined ? {} : { maxPinned: mount.maxPinned }),
            ...(mount.maxPinnedBytes === undefined ? {} : { maxPinnedBytes: mount.maxPinnedBytes }),
          };
        }));
      },
    });
  }

  async function notifyStore<TExtraBody>(
    spec: StoreSpec,
    options: StoreOptionsLike<TExtraBody>,
    outcome: Pick<MemoryStoreReceipt, "status" | "change" | "files">,
  ) {
    try {
      await spec.onStore?.({
        sessionId: options.session.id,
        layer: spec.layer,
        space: spec.space,
        layerId: spec.layerId,
        harnessDir: options.harnessDir ?? spec.harnessDir,
        ...outcome,
      });
    } catch (error) {
      reportAttachedError("memory.onStore", error, spec.layerId);
    }
  }

  async function store<TExtraBody>(
    spec: StoreSpec,
    options: StoreOptionsLike<TExtraBody>,
    cursor: Cursor,
    linkSession: MemoryLinkSession | undefined,
  ) {
    const attempted = attemptedFiles(options.changes);
    if (attempted.length === 0) {
      await notifyStore(spec, options, { status: "unchanged", files: [] });
      return;
    }
    const paths = attempted.map(({ path }) => path);
    const linkStored = (status: MemoryStoreLink["status"], change?: string) => {
      if (linkSession === undefined) return;
      deps.links.stored(linkSession, spec.harnessDir, {
        space: spec.space, status,
        spaceId: spec.layerId,
        ...(change === undefined ? {} : { change }),
      });
    };
    let answer: StoreAnswer;
    try {
      answer = await sendStore(spec, options, cursor, paths, linkSession);
    } catch (error) {
      linkStored("not_saved");
      await notifyStore(spec, options, { status: "not_saved", files: attempted });
      throw error;
    }
    const change = answer.change === undefined ? {} : { change: answer.change };
    linkStored(answer.status, answer.change);
    const operations = new Map(attempted.map(({ path, op }) => [path, op]));
    const files = answer.status === "unchanged" ? [] : answer.revisions?.map(({ path, op, revision }) => ({
      path, op: op ?? operations.get(path) ?? "put", revision,
    })) ?? attempted;
    await notifyStore(spec, options, { status: answer.status, files, ...change });
  }

  async function sendStore<TExtraBody>(
    spec: StoreSpec,
    options: StoreOptionsLike<TExtraBody>,
    cursor: Cursor,
    paths: readonly string[],
    linkSession: MemoryLinkSession | undefined,
    check?: "pins" | "document",
  ): Promise<StoreAnswer> {
    const created = Object.fromEntries(Object.entries(options.changes.created).map(([p, bytes]) => [p, decoder.decode(bytes)]));
    const updated = Object.fromEntries(Object.entries(options.changes.updated).map(([p, bytes]) => [p, decoder.decode(bytes)]));
    const deleted = [...options.changes.deleted];
    const base: Record<string, string> = {};
    for (const path of [...Object.keys(updated), ...deleted]) {
      const revision = cursor.revisions[path];
      if (revision !== undefined) base[path] = revision;
    }
    const turn = linkSession === undefined ? undefined : deps.links.turnOf(linkSession);
    // The step (span) in this turn's trace that wrote each file, when the tracer saw it.
    const wrote = linkSession === undefined ? {} : deps.links.takeSteps(linkSession, spec.harnessDir);
    const steps = Object.fromEntries(paths.flatMap((path) => (wrote[path] === undefined ? [] : [[path, wrote[path]]])));
    const body = {
      lease: cursor.lease,
      ...(check === undefined ? {} : { checkPins: true }),
      created,
      updated,
      deleted,
      base,
      ...(turn?.subject === undefined ? {} : { subject: turn.subject }),
      ...(turn?.traceId === undefined ? {} : { traceId: turn.traceId }),
      ...(turn?.said === undefined ? {} : { said: clipText(turn.said, 4000) }),
      ...(Object.keys(steps).length === 0 ? {} : { steps }),
    };
    if (check === "document") {
      return await deps.transport.request<StoreAnswer>("POST", "/memory/store", body, undefined, (status, answer) => {
        if (status >= 200 && status < 300 && (status !== 200 || !storeCheckAnswer.safeParse(answer).success)) {
          throw new Error(DOCUMENT_UNAVAILABLE);
        }
      });
    }
    return await request<StoreAnswer>("POST", "/memory/store", body);
  }

  function layers<TExtraBody>(options: LayersMemoryOptions<TExtraBody>): LayersMemory<TExtraBody> {
    const subjectOption = options?.subject;
    if (options == null || (subjectOption !== undefined && (typeof subjectOption !== "string" || !subjectOption.trim()))) {
      throw new TypeError("db.memory.layers needs a subject.");
    }
    const { environment: environmentOption, keys, roles, name, canWrite, listBytes, onStore } = options;
    if (environmentOption !== undefined && !isMemoryEnvironmentName(environmentOption)) {
      throw new TypeError(`db.memory.layers environment must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
    }
    const environment = environmentOption ?? deps.memoryEnvironment;
    async function resolve(
      turn: LayerTurn<TExtraBody>,
      readOnly: boolean,
      signal?: AbortSignal,
      metadata?: HarnessTurnMetadata,
    ): Promise<LayerLoadResult> {
      const none = { memory: [], layers: [], attachments: undefined };
      const subject = subjectOption ?? subjectFromTurnMetadata(metadata);
      if (subject === undefined) {
        reportAttachedError("memory.attached", MISSING_LAYER_SUBJECT);
        return none;
      }
      if (deps.offline) return none;
      try {
        const supplied = await keys?.(turn);
        if (supplied != null && (typeof supplied !== "object" ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(supplied)))) {
          throw new TypeError("Memory keys must be a record.");
        }
        const entries: [string, string][] = [];
        for (const [key, value] of Object.entries(supplied ?? {})) {
          if (value == null || (typeof value === "string" && !value.trim())) continue;
          if (typeof value !== "string") throw new TypeError("Memory keys must contain strings.");
          entries.push([key, value]);
        }
        const userLabel = name?.(turn);
        if (userLabel != null && typeof userLabel !== "string") throw new TypeError("Memory name must be a string.");
        const writable = !readOnly && (canWrite === undefined || (await canWrite(turn)) === true);
        const authorizedRoles = await roles?.(turn);
        if (roles !== undefined && authorizedRoles === undefined) throw new TypeError("Memory roles must be an array.");
        signal?.throwIfAborted();
        return await attached({
          subject, session: turn.session.id, keys: Object.fromEntries(entries),
          ...(authorizedRoles === undefined ? {} : { roles: authorizedRoles }),
          writable,
          ...(userLabel == null ? {} : { userLabel }),
          ...(listBytes === undefined ? {} : { listBytes }),
          ...(onStore === undefined ? {} : { onStore }),
        }, undefined, signal, environment);
      } catch (failure) {
        signal?.throwIfAborted();
        reportAttachedError("memory.attached", failure);
        return none;
      }
    }
    const declaration = {
      [REQUIRES_TURN_SUBJECT]: subjectOption === undefined,
      async forTurn(turn) {
        turn.abortSignal?.throwIfAborted();
        const { memory, warnings } = await resolve({ session: turn.session, extraBody: turn.extraBody }, false, turn.abortSignal, turn.metadata);
        if (warnings !== undefined) deps.links.warn?.(memoryTurnKey(turn.session.id, turn.turnId), warnings);
        return memory;
      },
      async [READ_LAYERS](turn) {
        const result = await resolve(turn, true);
        const turnId = turn.session.id;
        const loaded = await Promise.all(result.memory.map(async (mount, i): Promise<LoadedMemory> => {
          const layer = result.layers[i]!;
          const { files } = await mount.backend.load({ session: turn.session, turnId });
          const snapshot = deps.links.loadOf(memoryTurnKey(turn.session.id, turnId), layer.folder)?.snapshot;
          return { layer: layer.personal ? "user" : "org", space: layer.slug, description: mount.description, files, snapshot };
        }));
        return { loaded, warnings: result.warnings };
      },
    } satisfies LayersMemory<TExtraBody> & { readonly [REQUIRES_TURN_SUBJECT]: boolean };
    return declaration;
  }

  return {
    layers,
    attached,
    snapshotAttached,
    handler(options) {
      if (typeof options?.authorize !== "function") throw new TypeError("db.memory.handler needs an authorize(request) function.");
      const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      const problem = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
      return async (request) => {
        try {
          if (request.method !== "GET" && request.method !== "DELETE") return problem(405, "method_not_allowed", "GET lists your memory; DELETE forgets it.");
          const who = await options.authorize(request);
          if (who === null || who === undefined || typeof who.user !== "string" || who.user.length === 0) return problem(401, "unauthorized", "Sign in to see your memory.");
          const query = new URLSearchParams({ user: who.user, ...(who.org === undefined ? {} : { org: who.org }) });
          const url = new URL(request.url, "http://localhost");
          if (request.method === "GET") {
            const raw = await deps.transport.request<{ spaces: { space: { slug: string; description: string | null }; files: { path: string; summary: string | null; content: string; updatedAt: string | null }[] }[] }>(
              "GET",
              `/memory/person?${query}`,
            );
            const out: PersonMemory = {
              spaces: raw.spaces.map((s) => ({
                space: s.space.slug,
                description: s.space.description,
                files: s.files.map((f) => ({ path: f.path, summary: f.summary, content: f.content, updatedAt: f.updatedAt })),
              })),
            };
            return reply(200, out);
          }
          const path = url.searchParams.get("path");
          if (path !== null) {
            query.set("space", url.searchParams.get("space") ?? "me");
            query.set("path", path);
            await deps.transport.request("DELETE", `/memory/person/files?${query}`);
            return reply(200, { forgotten: path });
          }
          if (url.searchParams.get("all") !== "true") return problem(400, "bad_request", "Say what to forget: ?space=&path= for one file, or ?all=true for everything.");
          const result = await deps.transport.request<MemoryForgetResult>("DELETE", `/memory/person?${query}`);
          const purgePending = result.purgePending === true;
          return reply(purgePending ? 202 : 200, {
            forgotten: "all", files: result.files, ...(purgePending ? { purgePending: true } : {}),
          });
        } catch (error) {
          if (error instanceof LittleDBError && error.status === 404) return problem(404, "not_found", "There is no such memory.");
          deps.onError(error, { operation: "memory.handler" });
          return problem(502, "unavailable", "Memory is unavailable right now.");
        }
      };
    },

    async forgetUser(options) {
      const query = new URLSearchParams({ user: checkKey(options.user, "user"), ...(options.org === undefined ? {} : { org: options.org }) });
      return await deps.transport.request<MemoryForgetResult>("DELETE", `/memory/person?${query}`);
    },

    manage: ({ by, environment = deps.memoryEnvironment } = {}) => createMemoryManager(deps.transport, { by, environment }),
  };

}

// --- Workflows ----------------------------------------------------------------------------------

const NOTE_MAX_BYTES = 64 * 1024;

/** The memories a managed workflow named, read for one run, and the note its steps can be given. */
export type WorkflowMemory = {
  readonly loaded: readonly LoadedMemory[];
  /** The memory as text for a step's system prompt: each space, its description, and its files. */
  note(): string;
};

export function assertWorkflowMemorySubject<TExtraBody>(memory: LayersMemory<TExtraBody> | undefined): void {
  if (memory !== undefined && REQUIRES_TURN_SUBJECT in memory && memory[REQUIRES_TURN_SUBJECT] === true) {
    throw new TypeError("db.managedWorkflow memory needs a subject: the agent whose layers the workflow reads.");
  }
}

export async function readWorkflowMemory<TExtraBody>(
  memory: LayersMemory<TExtraBody> | undefined,
  context: LayerTurn<TExtraBody>,
): Promise<{ memory: WorkflowMemory; warnings?: readonly string[] | undefined }> {
  const { loaded, warnings } = memory === undefined ? { loaded: [] } : await memory[READ_LAYERS](context);
  const workflowMemory: WorkflowMemory = {
    loaded,
    note() {
      const parts = ["# Memory", "Read-only layers kept in LittleDB."];
      for (const m of loaded) {
        parts.push(`## ${m.space}`);
        if (m.description !== undefined) parts.push(m.description);
        const paths = Object.keys(m.files).sort();
        if (paths.length === 0) parts.push("No memories yet.");
        for (const path of paths) parts.push(`### ${path}\n${m.files[path]}`);
      }
      const text = parts.join("\n\n");
      const bytes = Buffer.byteLength(text);
      return bytes <= NOTE_MAX_BYTES ? text : `${Buffer.from(text).subarray(0, NOTE_MAX_BYTES).toString("utf8")}\n\n(Cut at ${NOTE_MAX_BYTES / 1024} KB.)`;
    },
  };
  return { warnings, memory: workflowMemory };
}
