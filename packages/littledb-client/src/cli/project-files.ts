import { createHash } from "node:crypto";
import { openAsBlob, createReadStream } from "node:fs";
import { appendFile, link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { safeMessage } from "../network-diagnostics.js";
import { CliError } from "./auth.js";
import { caseBatches, caseText, datasetImportKey, datasetNameFromFile, guessFileMapping, mappedFileRows, openDatasetFile, type FileCase } from "./dataset-file.js";
import { exportForDebugging } from "./debug-export.js";
import { tableCell } from "./format.js";

export const projectFileUsage = [
  "datasets import <file> [--name <dataset>] [--input <column>] [--expected <column>] [--tags <column>] [--project <slug>]",
  "datasets export <datasetId> [--format jsonl|csv] [--out <path>] [--project <slug>]",
  "traces export [--subject <ref>] [--status <status>] [--env <env>] [--q <text>] [--score <name>] [--max <score>] [--feedback <kind>] [--ids <ids>] [--session <id>] [--since <time>] [--until <time>] [--test only] [--out <path>] [--project <slug>]",
  "traces export --full [filters] [--whole-sessions] [--leave-out words,instructions] [--real-ids] [--out <path>] [--project <slug>]",
] as const;

type Flags = Record<string, string | undefined>;
type Progress = { rows: number; nextBatch: number };
export type ProjectApi = <T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type DatasetPage = { dataset: { id: string; projectId: string; updatedAt: string }; total: number; nextCursor: string | null; items: (FileCase & { id: string; datasetId: string })[] };
type TracePage = { download?: true; projectId: string; traces: { id: string; projectId: string }[]; nextCursor: string | null };

function selectedColumn(value: string | undefined, guessed: number, keys: readonly string[]) {
  if (value === undefined) return guessed;
  const index = keys.indexOf(value);
  if (index < 0) throw new CliError(`No column named "${value}".`);
  return index;
}

async function importDataset(path: string, flags: Flags, request: ProjectApi, status: (line: string) => void) {
  const signal = new AbortController().signal;
  const file = Object.assign(await openAsBlob(path), { name: basename(path) });
  const source = await openDatasetFile(file, signal);
  if (source.portable && (flags.input !== undefined || flags.expected !== undefined || flags.tags !== undefined)) {
    throw new CliError("A LittleDB JSONL export already specifies its columns. Omit the column flags.");
  }
  const guessed = guessFileMapping(source);
  const mapping = {
    input: selectedColumn(flags.input, guessed.input, source.keys),
    expected: selectedColumn(flags.expected, guessed.expected, source.keys),
    tags: selectedColumn(flags.tags, guessed.tags, source.keys),
  };
  if (!source.portable && mapping.input < 0) throw new CliError("Choose an Input column with --input.");
  let total = 0;
  let skipped = 0;
  for await (const row of mappedFileRows(source, mapping, signal)) {
    if ("item" in row) total++;
    else {
      skipped++;
      if (skipped <= 20) status(`Line ${row.line}: ${row.problem}`);
    }
  }
  if (skipped) status(`${skipped} rows left out.`);
  if (!total) throw new CliError("There are no test cases to add.");
  const name = flags.name?.trim() ?? datasetNameFromFile(file.name);
  if (!name || name.length > 200) throw new CliError("Use a dataset name of 1 to 200 characters.");
  const key = await datasetImportKey(source, mapping, name);
  const result = await request<{ dataset: { id: string }; fileImport?: Progress }>("POST", "/datasets", { name, fileImport: { key, total } });
  if (!result.fileImport || !validId(result.dataset.id)) throw new CliError("LittleDB did not confirm this import.");
  let progress = result.fileImport;
  const id = encodeURIComponent(result.dataset.id);
  let batch = 0;
  if (progress.rows < total) {
    for await (const items of caseBatches(source, mapping, signal)) {
      if (batch >= progress.nextBatch) {
        const result = await request<{ fileImport?: Progress }>("POST", `/datasets/${id}/items`, { items, fileImport: { key, batch } });
        if (!result.fileImport || result.fileImport.nextBatch <= batch || result.fileImport.rows > total) {
          throw new CliError("LittleDB did not confirm this batch. Run the command again with the original file to continue.");
        }
        progress = result.fileImport;
        status(`${progress.rows} of ${total} added`);
        if (progress.rows === total) break;
      }
      batch++;
    }
  }
  if (progress.rows !== total) throw new CliError("The file no longer matches its preview. Use the original file to continue.");
  status(`Dataset ${result.dataset.id} has all ${total} test cases from this import.`);
}

function validId(id: unknown): id is string {
  return typeof id === "string" && !!id && id !== "." && id !== "..";
}

function csvCell(value: string): string {
  const text = /^[\t\r\n]|^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

function caseLine({ input, expected, metadata, split, archived }: FileCase, csv: boolean) {
  const row = { input, expected, metadata, split, archived: archived === true };
  if (!csv) return JSON.stringify(row) + "\n";
  const tags = Array.isArray(metadata.tags) ? metadata.tags.map(caseText).join(", ") : caseText(metadata.tags);
  return [caseText(input), caseText(expected), tags, JSON.stringify(metadata), split ?? "", String(row.archived)].map(csvCell).join(",") + "\r\n";
}

function checkCursor(next: string | null, previous: string | null) {
  if (next !== null && (typeof next !== "string" || !next || next === previous)) throw new CliError("LittleDB did not advance the download.");
}

async function* datasetLines(id: string, csv: boolean, request: ProjectApi, signal: AbortSignal) {
  if (csv) yield "input,expected,tags,metadata,split,archived\r\n";
  let projectId: string | undefined;
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ pagination: "cursor", limit: "10" });
    if (cursor) params.set("cursor", cursor);
    const page: DatasetPage = await request<DatasetPage>("GET", `/datasets/${encodeURIComponent(id)}?${params}`, undefined, signal);
    if (page.dataset.id !== id || (projectId !== undefined && page.dataset.projectId !== projectId) ||
      page.items.some((item) => item.datasetId !== id)) throw new CliError("LittleDB returned a different dataset.");
    projectId = page.dataset.projectId;
    checkCursor(page.nextCursor, cursor);
    for (const item of page.items) yield caseLine(item, csv);
    cursor = page.nextCursor;
  } while (cursor);
}

const traceFlags = {
  subject: "subject", status: "status", env: "environment", q: "q", score: "scoreName",
  max: "maxScore", feedback: "feedback", ids: "ids", session: "sessionId", since: "since", until: "until", test: "test",
} as const;
const fullFlags = ["full", "whole-sessions", "real-ids", "leave-out"];

/** `2026-12-31`, a full time, or how long ago: `90m`, `24h`, `7d`. */
function timeOf(flag: string, value: string): string {
  const ago = /^(\d{1,6})(m|h|d)$/.exec(value);
  const at = ago ? Date.now() - Number(ago[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[ago[2] as "m" | "h" | "d"] : Date.parse(value);
  if (Number.isNaN(at)) throw new CliError(`--${flag} expects a time such as 2026-12-31T09:00 or 24h.`);
  return new Date(at).toISOString();
}

function traceQuery(flags: Flags): Record<string, string> {
  return Object.fromEntries(Object.entries(traceFlags).flatMap(([flag, query]) => {
    const value = flags[flag];
    return value === undefined ? [] : [[query, flag === "since" || flag === "until" ? timeOf(flag, value) : value]];
  }));
}

/** Disk-backed ID tracking keeps the export bounded even if a late span moves a trace
 * behind the current cursor. Each shard is scanned in a stream with a page-sized key set. */
async function uniqueTraces<T extends { id: string }>(rows: T[], directory: string, salt: string, signal: AbortSignal) {
  const groups = new Map<string, { keys: Set<string>; indices: Map<string, number> }>();
  rows.forEach(({ id }, index) => {
    const key = createHash("sha256").update(salt).update(id).digest("hex");
    const shard = key.slice(0, 3);
    const group = groups.get(shard) ?? { keys: new Set(), indices: new Map() };
    if (!group.keys.has(key)) {
      group.keys.add(key);
      group.indices.set(key, index);
    }
    groups.set(shard, group);
  });
  const keep = new Set<number>();
  for (const [shard, { keys, indices }] of groups) {
    signal.throwIfAborted();
    const path = join(directory, `ids-${shard}`);
    const handle = await open(path, "a+", 0o600);
    const reader = createInterface({ input: handle.createReadStream({ start: 0, autoClose: false }), crlfDelay: Infinity });
    try {
      for await (const key of reader) keys.delete(key);
    } finally {
      reader.close();
      await handle.close();
    }
    if (!keys.size) continue;
    await appendFile(path, [...keys].join("\n") + "\n", { mode: 0o600 });
    for (const key of keys) keep.add(indices.get(key)!);
  }
  return rows.filter((_, index) => keep.has(index));
}

async function* traceLines(query: Record<string, string>, request: ProjectApi, directory: string, signal: AbortSignal) {
  const params = new URLSearchParams({ ...query, download: "full", limit: "50" });
  let cursor: string | null = null;
  let projectId: string | undefined;
  do {
    if (cursor) params.set("cursor", cursor);
    const page = await request<TracePage>("GET", `/traces?${params}`, undefined, signal);
    if (page.download !== true || !validId(page.projectId) || (projectId !== undefined && page.projectId !== projectId) ||
      page.traces.some((trace) => trace.projectId !== page.projectId)) {
      throw new CliError("LittleDB did not return a complete trace page for the selected project.");
    }
    projectId = page.projectId;
    checkCursor(page.nextCursor, cursor);
    for (const { projectId: _, ...trace } of await uniqueTraces(page.traces, directory, basename(directory), signal)) yield JSON.stringify(trace) + "\n";
    cursor = page.nextCursor;
  } while (cursor);
}

export async function saveDownload(lines: (directory: string, signal: AbortSignal) => AsyncIterable<string>, out: string | undefined, stdout: NodeJS.WritableStream) {
  const target = out === undefined ? undefined : resolve(out);
  const alreadyExists = () => new CliError(`${safeMessage(tableCell(out))} already exists. Choose another name.`);
  if (target !== undefined) {
    // Check the directory entry itself, including a dangling symlink, before fetching any pages.
    const entry = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry) throw alreadyExists();
  }
  let written = 0;
  const abort = new AbortController();
  const stop = () => abort.abort(new CliError("Download stopped."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(target === undefined ? tmpdir() : dirname(target), ".littledb-download-"));
    const temp = join(directory, "download");
    const handle = await open(temp, "wx", 0o600);
    try {
      for await (const line of lines(directory, abort.signal)) {
        abort.signal.throwIfAborted();
        await handle.writeFile(line);
        written++;
      }
    } finally {
      await handle.close();
    }
    abort.signal.throwIfAborted();
    if (target === undefined) {
      await pipeline(createReadStream(temp), stdout, { end: false, signal: abort.signal });
    } else {
      // Keep the atomic no-overwrite check at the point of publication.
      try {
        await link(temp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw alreadyExists();
        }
        throw error;
      }
    }
    return written;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

export async function runProjectFiles(
  command: "import" | "dataset-export" | "trace-export", args: string[], flags: Flags, missing: ReadonlySet<string>,
  request: ProjectApi, status: (line: string) => void, stdout: NodeJS.WritableStream,
) {
  const [path] = args;
  const known = command === "import" ? ["name", "input", "expected", "tags"] : command === "dataset-export" ? ["format", "out"] : ["out", ...fullFlags, ...Object.keys(traceFlags)];
  const options = new Set(["url", "littledb-url", "project", "key", ...known]);
  for (const [name, value] of Object.entries(flags)) {
    if (!options.has(name)) throw new CliError(`Unknown file command flag --${name}.`);
    if (missing.has(name) || value === "") throw new CliError(`--${name} needs a value.`);
  }
  const usage = `Usage: littledb ${projectFileUsage[command === "import" ? 0 : command === "dataset-export" ? 1 : flags.full === undefined ? 2 : 3]}`;
  if (command === "import") {
    if (args.length !== 1 || !path) throw new CliError(usage);
    return importDataset(path, flags, request, status);
  }
  if (command === "dataset-export" && (args.length !== 1 || !validId(path))) throw new CliError(usage);
  if (command === "trace-export" && args.length) throw new CliError(usage);
  if (flags.format !== undefined && flags.format !== "csv" && flags.format !== "jsonl") throw new CliError("--format expects csv or jsonl.");
  if (flags.test !== undefined && flags.test !== "only") throw new CliError("--test expects only.");
  if (flags.max !== undefined && flags.score === undefined) throw new CliError("--max requires --score.");
  const query = traceQuery(flags);
  if (query.since && query.until && query.since >= query.until) throw new CliError("--until is before --since.");
  if (flags.full === undefined) {
    const other = fullFlags.find((flag) => flags[flag] !== undefined);
    if (other) throw new CliError(`--${other} needs --full.`);
  } else return exportForDebugging(flags, query, request, status, stdout);
  const lines = (directory: string, signal: AbortSignal) => command === "dataset-export"
    ? datasetLines(path!, flags.format === "csv", request, signal)
    : traceLines(query, request, directory, signal);
  const written = await saveDownload(lines, flags.out, stdout);
  if (flags.out !== undefined) {
    // Each yield is one record, except for the CSV header.
    const count = flags.format === "csv" ? written - 1 : written;
    const noun = command === "dataset-export" ? "case" : "trace";
    status(`Saved ${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"} to ${safeMessage(tableCell(flags.out))}.`);
  }
}
