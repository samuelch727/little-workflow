import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, parseEnv } from "node:util";
import { redactSecretValues } from "../network-diagnostics.js";
import { diagnosticRedactor, migrationCheckCodes, migrationCheckIds } from "./migrate-check.js";
import { directory, migrationCheckRoot, migrationReportUsage } from "./migrate-files.js";
import {
  migrationJournalMaxBytes, migrationNotes, readCheckHistory, readReportFile, reportJson, reportRecord, resolveReportId,
} from "./migrate-history.js";
import {
  migrationReportAgent, migrationReportMaxBytes, migrationReportRoute, migrationReportSchema,
  migrationReportSource, migrationReportStage, migrationReportVersion, type MigrationReport,
} from "./migrate-report-format.js";
import { littledbPackageVersion } from "./messages.js";

const severity = { skip: 0, pass: 1, warn: 2, fail: 3 } as const;
type Check = MigrationReport["checks"][number];
type CheckRow = Omit<Extract<Check, { status: "pass" }>, "runs" | "failed">
  | Omit<Exclude<Check, { status: "pass" }>, "runs" | "failed">;
type Run = MigrationReport["runs"][number];
type ReportIO = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  savedLogin: () => Promise<{ url: string; key?: string } | undefined>;
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  terminal: NodeJS.WritableStream & { isTTY?: boolean };
};

function allowed<T extends string>(choices: readonly T[], value: unknown): value is T {
  return (choices as readonly unknown[]).includes(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function summarizeChecks(history: ReturnType<typeof reportJson>[]): Check[] {
  const checks = new Map<string, Check>();
  for (const event of history) {
    if (event.type !== "check" || !Array.isArray(event.rows)) continue;
    const worst = new Map<string, CheckRow>();
    for (const value of event.rows) {
      const { id, status, code, ms } = reportRecord(value);
      if (!allowed(migrationCheckIds, id) || !allowed(["skip", "pass", "warn", "fail"], status) || !count(ms)) continue;
      const row: CheckRow | undefined = status === "pass"
        ? code === null || code === undefined ? { id, status, code: null, ms } : undefined
        : allowed(migrationCheckCodes, code) && code !== "needs_flag" ? { id, status, code, ms } : undefined;
      const previous = worst.get(id);
      if (row && (!previous || severity[row.status] >= severity[previous.status])) worst.set(id, row);
    }
    for (const row of worst.values()) {
      const previous = checks.get(row.id);
      if (row.status === "skip" && previous && previous.status !== "skip") continue;
      // V1 requires runs >= 1 even for an all-skip history. Never carry that placeholder forward.
      const runs = previous?.status === "skip" ? 0 : previous?.runs ?? 0;
      checks.set(row.id, { ...row, runs: runs + 1, failed: (previous?.failed ?? 0) + Number(row.status === "fail") });
    }
  }
  return [...checks.values()];
}

const tokenFields = ["inputTokens", "outputTokens", "cachedInputTokens"] as const;

function safeVersion(value: unknown) {
  const parsed = migrationReportVersion.safeParse(value);
  // Local SDK and launcher versions are numeric. A shaped but opaque label can be a name or key.
  return parsed.success && /^\d+\.\d+\.\d+(?:-(?:alpha|beta|dev|nightly|rc|canary)(?:[.-]?\d+)*)?$/.test(parsed.data)
    ? parsed.data : null;
}

function epoch(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

function summarizeRuns(events: ReturnType<typeof reportJson>[]): Run[] {
  type Totals = Omit<Run, "seconds"> & { elapsed: number | null };
  const totals = new Map<string, Totals>();
  let stretch: { row: Totals; started: number; usage?: Record<string, unknown> } | undefined;
  function accountUsage() {
    if (!stretch?.usage) return;
    const { row, usage } = stretch;
    if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
      row.costUsd = (row.costUsd ?? 0) + usage.costUsd;
    }
    for (const key of tokenFields) {
      if (count(usage[key])) row[key] = (row[key] ?? 0) + usage[key];
    }
  }
  for (const event of events) {
    if (event.type === "littledb.run") {
      accountUsage();
      stretch = undefined;
      const agent = migrationReportAgent.safeParse(event.agent);
      if (!agent.success) continue;
      const version = safeVersion(event.agentVersion);
      const key = JSON.stringify([agent.data, version]);
      let row = totals.get(key);
      if (!row) {
        row = { agent: agent.data, version, stretches: 0, continued: 0, failed: 0, elapsed: null, commands: 0 };
        totals.set(key, row);
      }
      row.stretches += 1;
      row.continued += Number(event.continue === true);
      stretch = { row, started: epoch(event.startedAt) };
    } else if (stretch) {
      if (event.type === "command") stretch.row.commands += 1;
      if (event.type === "usage") stretch.usage = reportRecord(event.usage);
      if (event.type === "exit") {
        const { row, started } = stretch;
        if (Number.isSafeInteger(event.code) && event.code !== 0) row.failed += 1;
        const ended = epoch(event.endedAt);
        if (ended >= started) row.elapsed = (row.elapsed ?? 0) + ended - started;
        accountUsage();
        stretch = undefined;
      }
    }
  }
  accountUsage();
  return [...totals.values()].slice(0, 16).map(({ elapsed, costUsd, inputTokens, outputTokens, cachedInputTokens, ...row }) => ({
    ...row,
    seconds: elapsed === null || !count(Math.round(elapsed / 1_000)) ? null : Math.round(elapsed / 1_000),
    ...(costUsd !== undefined && Number.isFinite(costUsd) ? { costUsd } : {}),
    ...(count(inputTokens) ? { inputTokens } : {}),
    ...(count(outputTokens) ? { outputTokens } : {}),
    ...(count(cachedInputTokens) ? { cachedInputTokens } : {}),
  }));
}

function normalizeLine(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
}

async function cleanGaps(
  value: unknown, folder: string, env: NodeJS.ProcessEnv, warn: (line: string) => void,
) {
  if (!Array.isArray(value)) {
    warn("Omitted status.json field gaps.");
    return [];
  }
  const retained = value.slice(-20);
  if (value.length > retained.length) warn(`Dropped ${value.length - retained.length} older status.json gaps.`);
  if (retained.length === 0) return [];
  try {
    // A failed read or invalid UTF-8 should not quietly disable the diagnostic scrubber.
    const dotenv = new Map<string, string | undefined>();
    for (const name of [".env.local", ".env"]) {
      const path = join(folder, name);
      const text = await readReportFile(path, migrationReportMaxBytes);
      if (text !== undefined) parseEnv(text);
      dotenv.set(path, text);
    }
    const redact = diagnosticRedactor({ folder, env, readText: async path => dotenv.get(path) }, redactSecretValues);
    const gaps: string[] = [];
    for (const line of retained) {
      if (typeof line !== "string") continue;
      let cleaned = await redact(normalizeLine(await redact(line)));
      cleaned = cleaned
        .replace(/\b(?:[a-z][a-z\d+.-]*(?::\/\/|%3a%2f%2f)|www\.)[^\s<>"']+/gi, "[link]")
        .replace(/[\p{L}\p{N}_.+%-]+@[\p{L}\p{N}.-]+\.[\p{L}\p{N}-]+/gu, "[email]")
        .replace(/(["'])(?:[A-Za-z]:[\\/]|\\\\|~?\/)[^"']+\1/g, "[path]")
        .replace(/(^|[\s(["'=])(?:[A-Za-z]:[\\/]|\\\\|~?\/)[^\s<>"')]+/g, "$1[path]")
        .replace(/\b(?:ldbm_|ldbak_|ldbgk_|ldb_)[A-Za-z0-9_-]+/gi, "[redacted]")
        .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/gi, "[redacted]")
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[link]");
      // Drop suspicious residual syntax rather than showing ambiguous references or code snippets.
      const remaining = cleaned.replace(/\[(?:redacted|link|email|path)\]/g, "");
      const referenceOrCode = /[@/\\`<>{}=]|%(?:2f|5c|40)|\b[\w-]+\.[a-z]{2,}\b/i;
      const namedIdentity = /\b(?:account|company|customer|organization|owner|person|project|tenant|workspace)\s*(?::|named\b|called\b)/i;
      if (!cleaned || referenceOrCode.test(remaining) || namedIdentity.test(remaining)) continue;
      const chars = [...cleaned];
      gaps.push(chars.length > 500 ? chars.slice(0, 499).join("") + "…" : cleaned);
    }
    if (gaps.length < retained.length) warn(`Omitted ${retained.length - gaps.length} status.json gaps that could not be cleaned.`);
    return gaps;
  } catch {
    warn("Omitted status.json gaps because their sensitive values could not be checked.");
    return [];
  }
}

function reportOrigin(value?: string) {
  try {
    if (!value) return undefined;
    const target = new URL(value);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      target.pathname !== "/" || target.search || target.hash) return undefined;
    return target.origin;
  } catch {
    return undefined;
  }
}

async function confirmReport(io: ReportIO, origin: string) {
  const terminal = createInterface({ input: io.input, output: io.terminal });
  const cancel = new AbortController();
  terminal.once("SIGINT", () => cancel.abort());
  terminal.once("close", () => cancel.abort());
  try {
    const answer = await terminal.question(`Send this report to ${origin}? [y/N] `, { signal: cancel.signal });
    return /^y(?:es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    terminal.close();
  }
}

async function sendReport(origin: string, key: string, id: string, body: string, warn: (line: string) => void) {
  let response: Response;
  try {
    response = await fetch(`${origin}/v1/migrations/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body,
      redirect: "manual",
    });
  } catch {
    warn("Could not reach LittleDB. The report's storage status is unknown.");
    return 1;
  }
  // Server prose can echo credentials or private report text. Use controlled diagnostics.
  void response.body?.cancel().catch(() => {});
  switch (response.status) {
    case 200:
    case 201:
      warn(`Sent migration report ${id}.`);
      return 0;
    case 400:
      warn("This LittleDB install did not accept the report format. Update the CLI.");
      break;
    case 404:
      warn("This LittleDB install does not take migration reports. Nothing was stored.");
      break;
    case 429:
      warn("Your organization has sent many reports today. Try again tomorrow.");
      break;
    default:
      warn(`LittleDB returned HTTP ${response.status}. The report's storage status is unknown.`);
  }
  return 1;
}

export async function runMigrationReport(
  argv: string[], write: (line: string) => void | Promise<void>, warn: (line: string) => void, io: ReportIO,
): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv, allowPositionals: true, options: { show: { type: "boolean" }, send: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
  } catch {
    warn(`Usage: littledb ${migrationReportUsage}`);
    return 2;
  }
  if (args.values.help) {
    await write(`Usage: littledb ${migrationReportUsage}`);
    return 0;
  }
  if (args.positionals.length > 1 || (args.values.show && args.values.send)) {
    warn(`Usage: littledb ${migrationReportUsage}`);
    return 2;
  }
  const folder = resolve(io.cwd, args.positionals[0] ?? ".");
  const dir = join(folder, migrationNotes);
  if (!await directory(dir).catch(() => false)) {
    warn("The migration folder needs a regular littledb-migration/ directory.");
    return 1;
  }
  const statusText = await readReportFile(join(dir, "status.json"), migrationReportMaxBytes).catch(() => {
    warn("Could not read status.json safely.");
    return undefined;
  });
  const status = reportJson(statusText ?? "");
  const history = await readCheckHistory(dir).catch(() => {
    warn("Could not read checks.jsonl safely.");
    return undefined;
  });
  const runText = await readReportFile(join(dir, "run.jsonl"), migrationJournalMaxBytes).catch(() => {
    warn("Could not read run.jsonl safely.");
    return undefined;
  });
  const events = runText?.split("\n").map(reportJson) ?? [];
  const { id, saved } = history === undefined ? { id: randomUUID(), saved: false } : await resolveReportId(dir, history);
  function statusField<T>(field: string, parse: (value: unknown) => T | null) {
    const value = parse(status[field]);
    if (value === null) warn(`Omitted status.json field ${field}.`);
    return value;
  }
  const report = migrationReportSchema.safeParse({
    version: 1, id, cli: littledbPackageVersion,
    skill: statusField("skill", safeVersion),
    agent: statusField("agent", value => allowed(["claude", "codex", "other"], value) ? value : null),
    source: statusField("source", value => migrationReportSource.safeParse(value).data ?? null),
    route: statusField("route", value => migrationReportRoute.safeParse(value).data ?? null),
    stage: statusField("stage", value => migrationReportStage.safeParse(value).data ?? null),
    checks: summarizeChecks(history ?? []), runs: summarizeRuns(events), gaps: await cleanGaps(status.gaps, folder, io.env, warn),
  });
  const output = report.success ? JSON.stringify(report.data, null, 2) : undefined;
  if (output === undefined || Buffer.byteLength(output) + 1 > migrationReportMaxBytes) {
    warn("Could not build a migration report within the version 1 format.");
    return 1;
  }
  await write(output);
  if (!saved) warn("Could not save this report ID. The preview uses a temporary ID.");
  const canSend = io.env[migrationCheckRoot] === undefined && io.input.isTTY === true && io.terminal.isTTY === true;
  const login = !args.values.send || canSend ? await io.savedLogin().catch(() => undefined) : undefined;
  const savedOrigin = reportOrigin(login?.url);
  const explicitKey = io.env.LITTLEDB_MANAGEMENT_KEY;
  const configuredOrigin = io.env.LITTLEDB_URL;
  const origin = explicitKey && configuredOrigin !== undefined ? reportOrigin(configuredOrigin) : savedOrigin;
  if (!args.values.send || canSend) {
    warn(origin ? `This report would go to ${origin}.` : "There is no LittleDB origin for this sign-in.");
  }
  warn("Nothing was sent. Only the gaps contain free text.");
  warn("The coding agent wrote the gaps. Recognizable secrets, links, email addresses and paths were filtered. Read the gaps before sending.");
  warn("Edit littledb-migration/status.json and run littledb migrate report again to review changes.");
  warn("To send, run littledb migrate report --send and answer yes at a terminal. That prompt is a CLI safeguard. The server verifies the management key and cannot verify who approved.");
  if (!args.values.send) return 0;
  if (!canSend) {
    warn("Sending a report needs a person at a terminal. Nothing was sent.");
    return 1;
  }
  if (!saved) return 1;
  const key = explicitKey ?? login?.key;
  if (!origin || !key || !/^ldbm_\S+$/.test(key) || (!explicitKey && configuredOrigin !== undefined && reportOrigin(configuredOrigin) !== savedOrigin)) {
    warn("Sending a report needs a LittleDB terminal sign-in and origin. Run littledb login.");
    return 1;
  }
  if (!await confirmReport(io, origin)) {
    warn("Nothing was sent.");
    return 0;
  }
  return sendReport(origin, key, id, output + "\n", warn);
}
