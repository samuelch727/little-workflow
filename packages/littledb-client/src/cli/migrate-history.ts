import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { Outcome } from "./migrate-check.js";
import { directory, info, migrationReportUuid, regularFile } from "./migrate-files.js";

export const migrationNotes = "littledb-migration";
export const migrationJournalMaxBytes = 16 * 1024 * 1024;
const historyFile = "checks.jsonl";

export function reportRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function reportJson(text: string): Record<string, unknown> {
  try { return reportRecord(JSON.parse(text)); } catch { return {}; }
}

export async function readReportFile(path: string, limit: number): Promise<string | undefined> {
  const bytes = await regularFile(path, limit);
  return bytes === undefined ? undefined : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function appendHistory(dir: string, entry: object) {
  if (!await directory(dir)) return false;
  const path = join(dir, historyFile);
  const append = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, append | constants.O_CREAT | constants.O_EXCL, 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    return open(path, append);
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
        (process.getuid !== undefined && stat.uid !== process.getuid())) return false;
    const currentPath = await info(path);
    if (currentPath?.ino !== stat.ino || currentPath.dev !== stat.dev) return false;
    const last = Buffer.alloc(1);
    if (stat.size) await file.read(last, 0, 1, stat.size - 1);
    const separator = stat.size > 0 && last[0] !== 10 ? "\n" : "";
    const record = Buffer.from(separator + JSON.stringify(entry) + "\n");
    const { bytesWritten } = await file.write(record);
    return bytesWritten === record.byteLength;
  } finally {
    await file.close();
  }
}

export async function appendCheckHistory(folder: string, results: readonly ({ id: string; ms: number } & Outcome)[]) {
  const rows = results.map(({ id, status, code, ms }) => ({ id, status, code: code ?? null, ms }));
  await appendHistory(join(folder, migrationNotes), { type: "check", at: new Date().toISOString(), rows }).catch(() => false);
}

export async function readCheckHistory(dir: string) {
  const contents = await readReportFile(join(dir, historyFile), migrationJournalMaxBytes);
  return contents?.split("\n").map(reportJson) ?? [];
}

function savedId(history: ReturnType<typeof reportJson>[]) {
  const ids = new Set(history.filter(row => row.type === "report").map(row => row.id));
  if (ids.size === 0) return undefined;
  const id = ids.values().next().value;
  if (ids.size !== 1 || typeof id !== "string" || !migrationReportUuid.test(id)) {
    throw new Error("Invalid report ID record.");
  }
  return id;
}

export async function resolveReportId(dir: string, history: ReturnType<typeof reportJson>[]) {
  const id = randomUUID();
  try {
    const existing = savedId(history);
    if (existing !== undefined) return { id: existing, saved: true };
    const lock = join(dir, ".report.lock");
    await mkdir(lock, { mode: 0o700 });
    try {
      const current = savedId(await readCheckHistory(dir));
      if (current !== undefined) return { id: current, saved: true };
      return { id, saved: await appendHistory(dir, { type: "report", id, at: new Date().toISOString() }) };
    } finally {
      await rmdir(lock);
    }
  } catch {
    return { id, saved: false };
  }
}
