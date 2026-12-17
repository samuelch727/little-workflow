import { z } from "zod";
import { migrationReportUuid } from "./migrate-files.js";

export const migrationReportMaxBytes = 64 * 1024;
export const migrationReportVersion = z.string().regex(/^[A-Za-z0-9.+-]{1,40}(?![\s\S])/);
export const migrationReportAgent = z.enum(["claude", "codex"]);
export const migrationReportSource = z.enum(["vercel-ai-sdk", "openai-agents-sdk", "langgraph", "claude-agent-sdk", "other"]);
export const migrationReportRoute = z.enum(["move", "connect", "wrap"]);
export const migrationReportStage = z.number().int().min(0).max(5);

const count = z.number().int().nonnegative();
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,39}(?![\s\S])/);
const baseCheck = {
  id: name,
  runs: count.min(1),
  failed: count,
  ms: count,
};
const check = z.discriminatedUnion("status", [
  z.strictObject({ ...baseCheck, status: z.literal("pass"), code: z.null() }),
  z.strictObject({ ...baseCheck, status: z.enum(["warn", "fail", "skip"]), code: name }),
]).refine(row => row.failed <= row.runs, { path: ["failed"] });
const run = z.strictObject({
  agent: migrationReportAgent,
  version: migrationReportVersion.nullable(),
  stretches: count.min(1),
  continued: count,
  failed: count,
  seconds: count.nullable(),
  commands: count,
  costUsd: z.number().nonnegative().optional(),
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cachedInputTokens: count.optional(),
});
const gap = z.string().refine(value => value.length > 0 && [...value].length <= 500 && !/[\p{Cc}\p{Cs}]/u.test(value));

export const migrationReportSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(migrationReportUuid),
  cli: migrationReportVersion,
  skill: migrationReportVersion.nullable(),
  agent: z.enum(["claude", "codex", "other"]).nullable(),
  source: migrationReportSource.nullable(),
  route: migrationReportRoute.nullable(),
  stage: migrationReportStage.nullable(),
  checks: z.array(check).max(40).refine(rows => new Set(rows.map(({ id }) => id)).size === rows.length),
  runs: z.array(run).max(16).refine(rows => new Set(rows.map(({ agent, version }) => JSON.stringify([agent, version]))).size === rows.length),
  gaps: z.array(gap).max(20),
});

export type MigrationReport = z.infer<typeof migrationReportSchema>;
