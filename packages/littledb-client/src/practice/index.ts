import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LittleDB } from "../client.js";
import { feedbackId } from "../feedback.js";
import { LittleDBError } from "../http.js";
import { sha256Hex } from "../util.js";
import { retryRateLimit } from "./retry.js";
import { passesCheck, validateScenarios, type PracticeScenario } from "./scenarios.js";

export { readScenarios, type PracticeScenario, type PracticeCheck } from "./scenarios.js";
export { harnessSender, managedAgentSender, type HarnessSenderOptions, type ManagedAgentSenderOptions } from "./senders.js";

export type PracticeResult = {
  /** The exact session ID LittleDB traced. */
  sessionId: string;
  traceId?: string;
  reply?: string;
  output?: unknown;
  facts?: Record<string, unknown>;
};

export type PracticeSession = Readonly<{ runId: string; sessionId: string }>;
export type PracticeSender = (scenario: PracticeScenario, session: PracticeSession) => Promise<PracticeResult>;
export type PracticeOptions = {
  db: Pick<LittleDB, "feedback" | "outcome"> & { readonly offline?: boolean };
  scenarios: readonly PracticeScenario[];
  send: PracticeSender;
  /** Reuse only to resume the same scenario file and destination. */
  runId?: string;
  concurrency?: number;
  /** Keep the default directory git-ignored in the template. */
  stateDir?: string;
  /** Hears after each session how many are finished, with those of an earlier try. */
  onProgress?: (finished: number, sessions: number) => void;
};

export type PracticeReport = {
  runId: string;
  offline: boolean;
  sessions: number;
  turns: number;
  thumbsUp: number;
  thumbsDown: number;
  outcomes: number;
  skipped: number;
  failed: string[];
  feedbackConflicts: string[];
  elapsedMs: number;
};

const completion = z.strictObject({
  passed: z.boolean(),
  feedback: z.enum(["up", "down", "silent", "conflict", "stale"]),
  outcome: z.boolean(),
});
type Completion = z.infer<typeof completion>;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readCompletion(file: string): Promise<Completion | undefined> {
  try {
    return completion.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function recordCompletion(directory: string, file: string, result: Completion): Promise<void> {
  const temporary = await mkdtemp(join(directory, ".pending-"));
  try {
    const staged = join(temporary, "done");
    await writeFile(staged, JSON.stringify(result), { mode: 0o600 });
    // Publish a complete record atomically. A concurrent runner cannot replace it.
    await link(staged, file);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function printSummary(report: PracticeReport): void {
  console.log(
    `Practice: ${report.sessions} sessions, ${report.turns} turns, ${report.thumbsUp} thumbs up, ` +
    `${report.thumbsDown} thumbs down, ${report.outcomes} outcomes, ${report.skipped} already finished (${report.elapsedMs} ms).`,
  );
  if (report.offline) console.log("LittleDB is offline. Nothing was sent.");
  if (report.failed.length) console.log(`Failed checks: ${report.failed.join(", ")}.`);
  if (report.feedbackConflicts.length) {
    console.log(`Kept the first feedback for: ${report.feedbackConflicts.join(", ")}.`);
  }
}

async function sendReports(
  db: PracticeOptions["db"], scenario: PracticeScenario, runId: string, result: PracticeResult, passed: boolean,
): Promise<Completion> {
  let feedback: Completion["feedback"] = scenario.silent ? "silent" : passed ? "up" : "down";
  if (db.offline !== true) {
    if (feedback !== "silent") {
      const target = result.traceId === undefined ? { sessionId: result.sessionId } : { traceId: result.traceId };
      const thumb = feedback;
      try {
        const receipt = await retryRateLimit(() => db.feedback({
          ...target, id: feedbackId(scenario.user, `${runId}:${scenario.id}`), userId: scenario.user,
          revision: 0, thumbs: thumb, ...(passed ? {} : { comment: scenario.comment }),
        }));
        if (receipt.stale) feedback = "stale";
      } catch (error) {
        if (!(error instanceof LittleDBError && error.code === "revision_conflict")) throw error;
        feedback = "conflict";
      }
    }
    const name = scenario.outcome;
    if (name !== undefined) {
      await retryRateLimit(() => db.outcome({ sessionId: result.sessionId, name, value: passed ? 1 : 0, revision: 0 }));
    }
  }
  return { passed, feedback, outcome: scenario.outcome !== undefined };
}

/** Play scripted sessions. Failed checks are reported as results. Execution and reporting errors throw. */
export async function runPractice({ db, scenarios, send, runId, concurrency = 1, stateDir = ".littledb-practice", onProgress }: PracticeOptions): Promise<PracticeReport> {
  const start = Date.now();
  const id = runId ?? new Date(start).toISOString();
  if (typeof id !== "string" || id.trim() === "" || id.length > 200) throw new Error("Invalid practice run id.");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Practice concurrency must be a positive integer.");
  const script = validateScenarios(scenarios);
  const offline = db.offline === true;
  const directory = join(stateDir, sha256Hex(JSON.stringify([offline, id])));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const entries: ({ result: Completion; skipped: boolean } | undefined)[] = [];
  let cursor = 0;
  let failure: Error | undefined;
  let finished = 0;
  async function worker(): Promise<void> {
    while (failure === undefined) {
      const index = cursor++;
      const item = script[index];
      if (item === undefined) return;
      const file = join(directory, `${sha256Hex(item.id)}.json`);
      let stage = "read the completion record";
      try {
        const previous = await readCompletion(file);
        if (previous !== undefined) {
          entries[index] = { result: previous, skipped: true };
          onProgress?.(++finished, script.length);
          continue;
        }
        stage = "play the scenario";
        const sessionId = `practice-${sha256Hex(JSON.stringify([id, item.id]))}`;
        const result = await retryRateLimit(() => send(item, { runId: id, sessionId }));
        if (result.sessionId !== sessionId) throw new Error("The sender returned a different session.");
        const passed = item.expect.every(check => passesCheck(result, check));
        stage = "send the report";
        const done = await sendReports(db, item, id, result, passed);
        stage = "save the completion record";
        await recordCompletion(directory, file, done);
        entries[index] = { result: done, skipped: false };
        onProgress?.(++finished, script.length);
      } catch (error) {
        const detail = error instanceof Error && "status" in error && error.status === 429
          ? " The service returned HTTP 429 without a usable retry time." : "";
        failure ??= new Error(`Practice scenario ${item.id} could not ${stage}.${detail}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, script.length) }, worker));
  if (failure !== undefined) throw failure;

  const report: PracticeReport = {
    runId: id, offline, elapsedMs: Date.now() - start, sessions: 0, turns: 0, thumbsUp: 0, thumbsDown: 0,
    outcomes: 0, skipped: 0, failed: [], feedbackConflicts: [],
  };
  for (const [i, item] of script.entries()) {
    const entry = entries[i]!;
    report.sessions++;
    report.turns += item.turns.length;
    if (entry.skipped) report.skipped++;
    if (!entry.result.passed) report.failed.push(item.id);
    if (entry.result.feedback === "up") report.thumbsUp++;
    if (entry.result.feedback === "down") report.thumbsDown++;
    if (entry.result.feedback === "conflict") report.feedbackConflicts.push(item.id);
    if (entry.result.outcome) report.outcomes++;
  }
  printSummary(report);
  return report;
}
