// This dependency-free reader implements the task 10 file format shared with the LittleDB web app.
/** Import and download wire format. The existing item route accepts this data as JSON. */
export type FileCase = { input: unknown; expected: unknown; metadata: Record<string, unknown>; split?: "dev" | "holdout"; archived?: boolean };
export type FileMapping = { input: number; expected: number; tags: number };
export type FileColumn = { label: string; example: string };
export type RowProblem = "missing input" | "too large" | "invalid row";
type DatasetFileInput = Blob & { name: string };
type FileRow = { line: number; cells: string[]; problem?: RowProblem };

/** Matches the stored item cap. Allow room in text records for doubled CSV quotes. */
const ITEM_BYTES = 1024 * 1024;
const MAX_RECORD = 2 * ITEM_BYTES + 4096;
const MAX_COLUMNS = 200;
const CHUNK_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const portableFields = ["input", "expected", "metadata", "split"];

async function* fileText(file: Blob, signal: AbortSignal, onBytes?: (bytes: ArrayBuffer) => Promise<void>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
    signal.throwIfAborted();
    const bytes = await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
    await onBytes?.(bytes);
    signal.throwIfAborted();
    yield decoder.decode(bytes, { stream: true });
    // Give rendering and input a turn even when reading from an already cached local file.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  yield decoder.decode();
}

async function* records(chunks: AsyncIterable<string>, delimiter: string | null): AsyncGenerator<FileRow> {
  let cells: string[] = [];
  let field = "";
  let state: "start" | "plain" | "quoted" | "closed" | "invalid" = "start";
  let size = 0;
  let over = false;
  let line = 1;
  let startLine = 1;
  let afterCr = false;
  let quotedCr = false;

  const append = (char: string) => { if (!over) field += char; };
  const pushField = () => {
    if (cells.length === MAX_COLUMNS) over = true;
    if (!over) cells.push(field);
    field = "";
  };
  const finish = (): FileRow | null => {
    pushField();
    const problem = over ? "too large" : state === "invalid" || state === "quoted" ? "invalid row" : undefined;
    const row: FileRow | null = !problem && (size === 0 || (delimiter === null && !cells[0]?.trim()))
      ? null
      : { line: startLine, cells, ...(problem && { problem }) };
    cells = [];
    field = "";
    state = "start";
    size = 0;
    over = false;
    return row;
  };

  for await (const chunk of chunks) {
    for (const char of chunk) {
      if (afterCr && char === "\n") {
        if (quotedCr) append(char);
        afterCr = false;
        continue;
      }
      afterCr = char === "\r";
      if (char === "\r" || char === "\n") {
        line++;
        quotedCr = state === "quoted";
        if (!quotedCr) {
          const row = finish();
          if (row) yield row;
          startLine = line;
          continue;
        }
      }
      if (++size > MAX_RECORD) over = true;
      if (delimiter === null) {
        append(char);
      } else if (state === "quoted") {
        if (char === '"') state = "closed";
        else append(char);
      } else if (state === "closed" && char === '"') {
        append(char);
        state = "quoted";
      } else if (state !== "invalid" && char === delimiter) {
        pushField();
        state = "start";
      } else if (state === "start" && char === '"') {
        state = "quoted";
      } else if (state === "closed" || char === '"') {
        state = "invalid";
      } else if (state !== "invalid") {
        append(char);
        state = "plain";
      }
    }
  }
  const row = finish();
  if (row) yield row;
}

async function separator(file: Blob, signal: AbortSignal) {
  const choices = [",", ";", "\t"];
  const counts = [0, 0, 0];
  let quoted = false;
  let hasHeader = false;
  let size = 0;
  for await (const chunk of fileText(file, signal)) {
    for (const char of chunk) {
      if (++size > MAX_RECORD) return choices[0]!;
      if (!quoted && (char === "\n" || char === "\r")) {
        if (hasHeader) return choices[counts.indexOf(Math.max(...counts))]!;
        counts.fill(0);
        continue;
      }
      if (char === '"') quoted = !quoted;
      if (char.trim() || char === "\t") hasHeader = true;
      if (quoted) continue;
      const column = choices.indexOf(char);
      if (column >= 0) counts[column]!++;
    }
  }
  return choices[counts.indexOf(Math.max(...counts))]!;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return object(value) ? value : null;
  } catch {
    return null;
  }
}

function portableCase(value: Record<string, unknown>): FileCase | null {
  const archived = Object.hasOwn(value, "archived");
  if (Object.keys(value).length !== portableFields.length + Number(archived) || !portableFields.every((key) => Object.hasOwn(value, key))) return null;
  if (!object(value.metadata) || (value.split !== "dev" && value.split !== "holdout")) return null;
  if (archived && typeof value.archived !== "boolean") return null;
  return { input: value.input, expected: value.expected, metadata: value.metadata, split: value.split, ...(value.archived === true && { archived: true }) };
}

export function caseText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
}

export type DatasetFile = { file: DatasetFileInput; delimiter: string | null; keys: string[]; columns: FileColumn[]; portable: boolean; fingerprint: string };

export async function openDatasetFile(file: DatasetFileInput, signal: AbortSignal): Promise<DatasetFile> {
  const ext = file.name.split(".").at(-1)?.toLowerCase();
  if (ext !== "csv" && ext !== "jsonl" && ext !== "ndjson") throw new Error("Choose a CSV or JSONL file.");
  const delimiter = ext === "csv" ? await separator(file, signal) : null;

  const hashes = new Uint8Array(Math.ceil(file.size / CHUNK_BYTES) * 32);
  let hashOffset = 0;
  const chunks = fileText(file, signal, async (bytes) => {
    hashes.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), hashOffset);
    hashOffset += 32;
  });
  let keys: string[] = [];
  let first: Record<string, unknown> | undefined;
  const seen = new Set<string>();
  let portable = false;
  let headerSeen = false;
  for await (const row of records(chunks, delimiter)) {
    if (delimiter !== null) {
      if (headerSeen) continue;
      headerSeen = true;
      if (row.problem) throw new Error("The CSV header is invalid or too large.");
      keys = row.cells.map((cell) => cell.trim());
      if (keys.some((key) => !key)) throw new Error("Give every CSV column a name.");
      if (new Set(keys.map((key) => key.toLowerCase())).size !== keys.length) throw new Error("Give each CSV column a different name.");
      continue;
    }
    const parsed = row.problem ? null : jsonObject(row.cells[0]!);
    if (!parsed) continue;
    if (!first) {
      first = parsed;
      portable = portableCase(parsed) !== null;
    }
    for (const key of Object.keys(parsed)) {
      if (seen.size >= MAX_COLUMNS && !seen.has(key)) throw new Error(`Choose a file with at most ${MAX_COLUMNS} columns.`);
      seen.add(key);
    }
  }
  if (delimiter === null) keys = [...seen];

  let sample: unknown[] = keys.map((key) => first && Object.hasOwn(first, key) ? first[key] : "");
  if (delimiter !== null && keys.length) {
    let skipHeader = true;
    for await (const row of records(fileText(file, signal), delimiter)) {
      if (skipHeader) {
        skipHeader = false;
        continue;
      }
      if (!row.problem && row.cells.length === keys.length) sample = row.cells;
      break;
    }
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", hashes));
  const fingerprint = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { file, delimiter, keys, columns: keys.map((label, i) => ({ label, example: caseText(sample[i]).slice(0, 250) })), portable, fingerprint };
}

export function guessFileMapping({ keys }: DatasetFile): FileMapping {
  const names = keys.map((key) => key.toLowerCase().trim().replace(/[ _-]+/g, ""));
  const find = (aliases: string[]) => aliases.map((name) => names.indexOf(name)).find((index) => index >= 0) ?? -1;
  return {
    input: find(["input", "question", "prompt", "query", "request"]),
    expected: find(["expected", "expectedanswer", "expectedoutput", "answer", "output", "response"]),
    tags: find(["tags", "tag", "topic", "category", "labels"]),
  };
}

function fileTags(value: unknown): string[] {
  const tags = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;]/) : [];
  return [...new Set(tags.flatMap((tag) => typeof tag === "string" && tag.trim() ? [tag.trim()] : []))];
}

export type MappedFileRow = { line: number } & ({ item: FileCase; bytes: number } | { problem: RowProblem });

export async function* mappedFileRows(source: DatasetFile, mapping: FileMapping, signal: AbortSignal): AsyncGenerator<MappedFileRow> {
  const { file, delimiter, keys, portable } = source;
  let skipHeader = delimiter !== null;
  for await (const { line, cells, problem } of records(fileText(file, signal), delimiter)) {
    if (skipHeader) {
      skipHeader = false;
      continue;
    }
    const parsed = delimiter === null && !problem ? jsonObject(cells[0]!) : null;
    if (problem || (delimiter === null ? !parsed : cells.length !== keys.length)) {
      yield { line, problem: problem ?? "invalid row" };
      continue;
    }
    let item: FileCase;
    if (portable) {
      const saved = portableCase(parsed!);
      if (!saved) {
        yield { line, problem: "invalid row" };
        continue;
      }
      item = saved;
    } else {
      const value = (column: number) => column < 0 ? undefined : parsed
        ? Object.hasOwn(parsed, keys[column]!) ? parsed[keys[column]!] : undefined
        : cells[column];
      const input = value(mapping.input);
      if (input == null || (typeof input === "string" && !input.trim())) {
        yield { line, problem: "missing input" };
        continue;
      }
      const tags = fileTags(value(mapping.tags));
      item = { input, expected: value(mapping.expected) ?? null, metadata: tags.length ? { tags } : {} };
    }
    let bytes: number;
    try {
      bytes = encoder.encode(JSON.stringify(item)).byteLength;
    } catch {
      yield { line, problem: "invalid row" };
      continue;
    }
    // The server stores input, expected and metadata. Split is outside the stored item.
    const bodyBytes = bytes - (item.split ? `,"split":"${item.split}"`.length : 0) - (item.archived ? ',"archived":true'.length : 0);
    if (bodyBytes > ITEM_BYTES) {
      yield { line, problem: "too large" };
    } else {
      yield { line, item, bytes };
    }
  }
}

export async function* caseBatches(source: DatasetFile, mapping: FileMapping, signal: AbortSignal) {
  let items: FileCase[] = [];
  let bytes = 0;
  for await (const row of mappedFileRows(source, mapping, signal)) {
    if (!("item" in row)) continue;
    // Allow for REST's encoding of each item as JSON text inside the mutation's arguments.
    if (items.length >= 250 || (items.length > 0 && bytes + row.bytes > 1024 * 1024)) {
      yield items;
      items = [];
      bytes = 0;
    }
    items.push(row.item);
    bytes += row.bytes;
  }
  if (items.length) yield items;
}

export function datasetNameFromFile(name: string) {
  return (name.replace(/\.(?:csv|jsonl|ndjson)$/i, "").trim() || "Test cases").slice(0, 200).trim();
}

export async function datasetImportKey(source: DatasetFile, mapping: FileMapping, name: string) {
  // File bytes, name, column choices and the batch recipe identify one import. A reload or a
  // lost create response can recover it without storing the file or a draft in browser storage.
  const identity = JSON.stringify([1, name, source.fingerprint, source.portable ? null : [mapping.input, mapping.expected, mapping.tags]]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
