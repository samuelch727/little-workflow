import type { LanguageModel, ModelMessage, Tool } from "ai";
import { HarnessInputError } from "./errors.js";
import { sha256Hex } from "./ids.js";
import type { FileWriter } from "./types.js";

type ToolResultOutput = Awaited<ReturnType<NonNullable<Tool["toModelOutput"]>>>;

const MARK = Symbol.for("little-harness.tool-content");
export const TOOL_CONTENT_TYPE = "harness.tool_content";
const REF_PREFIX = "harness-tool-file:";
const KEY = /^[0-9a-f]{32}\/[0-9a-f]{64}$/;

/** A part of what a tool hands the model: text, or a file as bytes and a media type. */
export type ToolContentPart =
  | { type: "text"; text: string }
  | { type: "file"; data: Uint8Array; mediaType: string; filename?: string };

/**
 * A tool's result that shows the model text and files, made by {@link toolContent}. Only the
 * harness reads it: the bytes leave the result before anything else sees it.
 */
export type HarnessToolContent = {
  readonly type: typeof TOOL_CONTENT_TYPE;
  readonly parts: readonly ToolContentPart[];
};

/** Why a file in a tool's result was not shown to the model. */
export type ToolFileNotShown = "route" | "no_store" | "gone";

/** What stays in a tool's result in place of a file: its size and hash, never its bytes. */
export type StoredToolFile = {
  type: "file";
  mediaType: string;
  bytes: number;
  sha256: string;
  filename?: string;
  /** Present when the file was kept for the model. */
  ref?: string;
  /** Present when the model was not shown the file this turn, with the reason. */
  notShown?: ToolFileNotShown;
};

/** The small JSON a {@link toolContent} result becomes, for the journal, trace, stream and chat. */
export type StoredToolContent = {
  type: typeof TOOL_CONTENT_TYPE;
  parts: Array<{ type: "text"; text: string } | StoredToolFile>;
};

/** The kinds of file a model route can take in a tool's result. */
export type ToolFileKind = "image" | "pdf";

/**
 * Which files the model may be shown in a tool's result: a list, or a function of the turn's
 * model. Without it, the harness knows Anthropic Messages and OpenAI Responses (images and PDFs)
 * and DeepSeek (images); any other model is shown `[file not shown to the model: <type>]`.
 */
export type ToolFileInput = readonly ToolFileKind[] | ((model: LanguageModel | undefined) => readonly ToolFileKind[]);

/**
 * Where the files of tools' results are kept between the call and the model requests that show
 * them. The harness makes each key, and reads a file back by the same key. A host passes one
 * through `prepareTurn`; `localHost()` keeps them in the session's files.
 */
export type ToolFileStore = {
  write(key: string, data: Uint8Array, options: { mediaType: string }): Promise<void>;
  /** The bytes kept under `key`, or undefined when they are gone. */
  read(key: string): Promise<Uint8Array | undefined>;
  /** Whether `key` is still kept, without reading it. Falls back to `read`. */
  has?(key: string): Promise<boolean>;
};

/** @internal The turn's view of tool files: where they are kept, and what its model takes. */
export type ToolFileView = {
  store?: ToolFileStore | undefined;
  accepts(mediaType: string): boolean;
};

/**
 * Hands the model text and files from a tool's `execute`:
 *
 * ```ts
 * return toolContent([{ type: "text", text: "Sales by month" }, { type: "file", data: png, mediaType: "image/png" }]);
 * ```
 *
 * The model sees the files inside the tool's result where its route takes them. The journal,
 * trace, stream and saved chat get each file's media type, size and SHA-256, never its bytes.
 */
export function toolContent(parts: readonly ToolContentPart[]): HarnessToolContent {
  if (!Array.isArray(parts)) throw new HarnessInputError("toolContent takes a list of parts.");
  const copied = parts.map((part): ToolContentPart => {
    if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (part?.type === "file" && part.data instanceof Uint8Array &&
        typeof part.mediaType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(part.mediaType)) {
      return {
        type: "file", data: part.data, mediaType: part.mediaType.toLowerCase(),
        ...(typeof part.filename === "string" ? { filename: part.filename } : {}),
      };
    }
    throw new HarnessInputError("A toolContent part is { type: \"text\", text } or { type: \"file\", data: Uint8Array, mediaType }.");
  });
  const value = { type: TOOL_CONTENT_TYPE as typeof TOOL_CONTENT_TYPE, parts: Object.freeze(copied) };
  Object.defineProperty(value, MARK, { value: true });
  // A result that reaches a serializer without passing the harness still holds no bytes.
  Object.defineProperty(value, "toJSON", { value: () => unstoredToolContent(value) });
  return Object.freeze(value) as HarnessToolContent;
}

export function isToolContent(value: unknown): value is HarnessToolContent {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[MARK] === true;
}

/** The fixed line the model gets in place of a file it is not shown. */
export function unshownFileLine(mediaType: string): string {
  return `[file not shown to the model: ${mediaType}]`;
}

const sendable: Readonly<Record<string, ToolFileKind>> = {
  "image/png": "image", "image/jpeg": "image", "image/webp": "image", "image/gif": "image",
  "application/pdf": "pdf",
};

const knownRoutes: Readonly<Record<string, readonly ToolFileKind[]>> = {
  "anthropic.messages": ["image", "pdf"],
  "openai.responses": ["image", "pdf"],
  "deepseek.chat": ["image"],
};

/**
 * @internal What the turn's model is shown, in this order: what the host passed, the harness's
 * `toolFileInput`, then the routes the harness knows.
 */
export function toolFileAccepts(options: {
  host?: ToolFileInput | undefined;
  option?: ToolFileInput | undefined;
  model: LanguageModel | undefined;
}): (mediaType: string) => boolean {
  const input = options.host ?? options.option;
  const kinds = new Set(typeof input === "function" ? input(options.model)
    : input ?? (typeof options.model === "object" && options.model !== null ? knownRoutes[options.model.provider] ?? [] : []));
  return mediaType => {
    const kind = sendable[mediaType];
    return kind !== undefined && kinds.has(kind);
  };
}

function callKey(toolCallId: string): string {
  return sha256Hex(`little-harness.tool-call:${toolCallId}`).slice(0, 32);
}

function keyOf(ref: unknown, toolCallId: string | undefined): string | undefined {
  if (typeof ref !== "string" || !ref.startsWith(REF_PREFIX) || toolCallId === undefined) return undefined;
  const key = ref.slice(REF_PREFIX.length);
  // A file is read only for the call that kept it, so a copied reference finds nothing.
  return KEY.test(key) && key.startsWith(`${callKey(toolCallId)}/`) ? key : undefined;
}

export function isToolFileReference(value: string): boolean {
  return value.startsWith(REF_PREFIX) && KEY.test(value.slice(REF_PREFIX.length));
}

/** @internal A file part's data that names a tool's kept file, as a URL or as saved JSON. */
export function isToolFileData(data: unknown): boolean {
  if (typeof data !== "object" || data === null || (data as { type?: unknown }).type !== "url") return false;
  const url = (data as { url?: unknown }).url;
  return isToolFileReference(url instanceof URL ? url.href : typeof url === "string" ? url : "");
}

/**
 * @internal structuredClone for model messages that may name a tool's file: the reference stays,
 * or becomes again, the URL the AI SDK wants. structuredClone alone refuses a URL.
 */
export function cloneWithToolFiles<T>(value: T): T {
  const walk = (item: unknown): unknown => {
    if (item === null || typeof item !== "object") return item;
    if (item instanceof URL) return new URL(item.href);
    if (Array.isArray(item)) return item.map(walk);
    if (Object.getPrototypeOf(item) !== Object.prototype) return structuredClone(item);
    const record = item as Record<string, unknown>;
    if (Object.keys(record).length === 2 && isToolFileData(record)) {
      return { type: "url", url: new URL(String(record.url instanceof URL ? record.url.href : record.url)) };
    }
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, walk(entry)]));
  };
  return walk(value) as T;
}

function textPart(part: { type: "text"; text: string }) {
  return { type: "text" as const, text: part.text };
}

function storedFile(part: Extract<ToolContentPart, { type: "file" }>, extra: Partial<StoredToolFile>): StoredToolFile {
  return {
    type: "file", mediaType: part.mediaType, bytes: part.data.byteLength, sha256: sha256Hex(part.data),
    ...(part.filename === undefined ? {} : { filename: part.filename }),
    ...extra,
  };
}

/** A {@link toolContent} value as small JSON with nothing kept: a stand-in's, or one with no store. */
export function unstoredToolContent(value: HarnessToolContent): StoredToolContent {
  return {
    type: TOOL_CONTENT_TYPE,
    parts: value.parts.map(part => part.type === "text" ? textPart(part) : storedFile(part, { notShown: "no_store" })),
  };
}

/** @internal In the tool wrapper: each file goes to the store once, and the result becomes small JSON. */
export async function storeToolContent(value: unknown, toolCallId: string | undefined, view: ToolFileView | undefined): Promise<unknown> {
  if (!isToolContent(value)) return value;
  const store = view?.store;
  if (store === undefined || toolCallId === undefined) return unstoredToolContent(value);
  const parts: StoredToolContent["parts"] = [];
  for (const part of value.parts) {
    if (part.type === "text") {
      parts.push(textPart(part));
      continue;
    }
    const file = storedFile(part, {});
    const key = `${callKey(toolCallId)}/${file.sha256}`;
    try {
      await store.write(key, part.data, { mediaType: part.mediaType });
    } catch {
      // A file that could not be kept is not shown; the call's text still reaches the model.
      parts.push({ ...file, notShown: "no_store" });
      continue;
    }
    file.ref = `${REF_PREFIX}${key}`;
    if (!view!.accepts(part.mediaType)) file.notShown = "route";
    parts.push(file);
  }
  return { type: TOOL_CONTENT_TYPE, parts } satisfies StoredToolContent;
}

export function isStoredToolContent(value: unknown): value is StoredToolContent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.type !== TOOL_CONTENT_TYPE || !Array.isArray(record.parts) ||
      Object.keys(record).some(key => key !== "type" && key !== "parts")) return false;
  return record.parts.every(part => {
    if (typeof part !== "object" || part === null) return false;
    const entry = part as Record<string, unknown>;
    if (entry.type === "text") return typeof entry.text === "string";
    return entry.type === "file" && typeof entry.mediaType === "string" &&
      typeof entry.bytes === "number" && typeof entry.sha256 === "string";
  });
}

async function kept(store: ToolFileStore, key: string): Promise<boolean> {
  try {
    return store.has ? await store.has(key) : await store.read(key) !== undefined;
  } catch {
    return false;
  }
}

/**
 * @internal The model output for small JSON: text parts, and a file part holding the reference
 * where the file is still kept and the route takes it; otherwise the fixed line. With no file to
 * show, the output is text, which every adapter sends as it is.
 */
export async function toolContentModelOutput(
  value: StoredToolContent,
  toolCallId: string | undefined,
  view: ToolFileView | undefined,
): Promise<ToolResultOutput> {
  const out: Extract<ToolResultOutput, { type: "content" }>["value"] = [];
  for (const part of value.parts) {
    if (part.type === "text") {
      out.push(textPart(part));
      continue;
    }
    // A file one turn's route did not take is shown by a later turn whose route takes it.
    const key = keyOf(part.ref, toolCallId);
    if (key !== undefined && view?.store !== undefined && view.accepts(part.mediaType) && await kept(view.store, key)) {
      out.push({
        type: "file", mediaType: part.mediaType, data: { type: "url", url: new URL(`${REF_PREFIX}${key}`) },
        ...(part.filename === undefined ? {} : { filename: part.filename }),
      });
    } else {
      out.push({ type: "text", text: unshownFileLine(part.mediaType) });
    }
  }
  return out.every(part => part.type === "text")
    ? { type: "text", value: out.map(part => (part as { text: string }).text).join("\n") }
    : { type: "content", value: out };
}

/**
 * @internal On a replayed call: the reason a file the turn can no longer show is not shown, so
 * the tool's trace record says why.
 */
export async function withGoneFiles(value: unknown, toolCallId: string | undefined, view: ToolFileView | undefined): Promise<unknown> {
  if (!isStoredToolContent(value)) return value;
  let changed = false;
  const parts: StoredToolContent["parts"] = [];
  for (const part of value.parts) {
    if (part.type === "file" && part.notShown === undefined) {
      const key = keyOf(part.ref, toolCallId);
      const reason: ToolFileNotShown | undefined = view?.store === undefined ? "no_store"
        : key === undefined || !await kept(view.store, key) ? "gone"
        : view.accepts(part.mediaType) ? undefined : "route";
      if (reason !== undefined) {
        parts.push({ ...part, notShown: reason });
        changed = true;
        continue;
      }
    }
    parts.push(part);
  }
  return changed ? { ...value, parts } : value;
}

/** @internal Reads a reference the turn's model output holds. */
export async function readToolFile(view: ToolFileView | undefined, url: string): Promise<Uint8Array | undefined> {
  if (view?.store === undefined || !isToolFileReference(url)) return undefined;
  const key = url.slice(REF_PREFIX.length);
  const data = await view.store.read(key);
  // The key names the bytes' hash: anything else is not the file the tool made.
  return data instanceof Uint8Array && sha256Hex(data) === key.slice(33) ? data : undefined;
}

/** The ready store of a developer's own runtime: the session's files, beside spooled results. */
export function sessionToolFileStore(files: FileWriter, dir = "/session/.tool-files"): ToolFileStore {
  const path = (key: string) => {
    if (!KEY.test(key)) throw new HarnessInputError("Invalid tool file key.");
    return `${dir}/${key}`;
  };
  return {
    async write(key, data, { mediaType }) {
      await files.write(path(key), data, { mediaType, metadata: { toolFile: true } });
    },
    async read(key) {
      try {
        return (await files.read(path(key), { encoding: "bytes" })).content;
      } catch {
        return undefined;
      }
    },
    async has(key) {
      const target = path(key);
      try {
        const entries = await files.list(target.slice(0, target.lastIndexOf("/")));
        return entries.some(entry => entry.kind === "file" && entry.path.replace(/^\/+/, "") === target.replace(/^\/+/, ""));
      } catch {
        return false;
      }
    },
  };
}

/** @internal A result's text with the fixed line for each file, for a model that is not shown files. */
export function toolContentLines(value: StoredToolContent): string {
  return value.parts.map(part => part.type === "text" ? part.text : unshownFileLine(part.mediaType)).join("\n");
}

/** @internal A file in a tool's result, for summaries and progress checks. */
export function toolContentText(value: StoredToolContent): string {
  return value.parts.map(part => part.type === "text" ? part.text : `[attached file: ${part.mediaType}]`).join("\n");
}

/**
 * @internal Earlier tool results in a turn's messages: the harness's small JSON becomes its text
 * and files, and a file part it made earlier whose bytes are gone or not taken becomes the line.
 */
export async function showToolContent(messages: ModelMessage[], view: ToolFileView | undefined): Promise<void> {
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      if (part.output.type === "json" && isStoredToolContent(part.output.value)) {
        part.output = await toolContentModelOutput(part.output.value, part.toolCallId, view);
        continue;
      }
      if (part.output.type !== "content") continue;
      const value = part.output.value;
      let replaced = false;
      for (let index = 0; index < value.length; index++) {
        const item = value[index]!;
        if (item.type !== "file" || typeof item.data !== "object" || item.data === null || !("type" in item.data) ||
            item.data.type !== "url") continue;
        const href = String(item.data.url instanceof URL ? item.data.url.href : item.data.url);
        if (!href.startsWith(REF_PREFIX)) continue;
        const key = keyOf(href, part.toolCallId);
        const shown = key !== undefined && view?.store !== undefined && view.accepts(item.mediaType) && await kept(view.store, key);
        if (!shown) {
          value[index] = { type: "text", text: unshownFileLine(item.mediaType) };
          replaced = true;
        } else if (!(item.data.url instanceof URL)) {
          // A parked turn's saved messages hold the reference as a string; the SDK wants a URL.
          value[index] = { ...item, data: { type: "url", url: new URL(href) } };
        }
      }
      if (replaced && value.every(item => item.type === "text")) {
        part.output = { type: "text", value: value.map(item => (item as { text: string }).text).join("\n") };
      }
    }
  }
}
