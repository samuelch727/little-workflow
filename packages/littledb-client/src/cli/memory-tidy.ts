import { z } from "zod";
import { groupsAgree, selectedCopy, type MemoryGroups } from "../memory-groups.js";
import { CliError } from "./auth.js";

const count = z.number().int().nonnegative();
const counts = z.object({ merged: count, settled: count, described: count, moved: count });
const undoCounts = z.object({ restored: count, left: count });
const roundUndoCounts = undoCounts.extend({ copies: count });
const undo = undoCounts.extend({
  at: z.string(), by: z.string().nullable(), byName: z.string().nullish(), running: z.boolean().optional(),
});
const roundStopped = z.enum(["no_model_key", "unsupported_reasoning", "over_cap"]);
const claim = z.object({ tidy: z.string() });
const entry = z.object({
  id: z.string(), round: z.string().nullish(), at: z.string(), by: z.enum(["rule", "person"]),
  actor: z.string().nullish(), actorName: z.string().nullish(),
  agentVersion: z.number().nullable(), model: z.string().nullable(), read: count, of: count, counts,
  skipped: z.object({ written: count, waiting: count, refused: count }), pins: count,
  costUsd: z.number().nullable(), usageUnknown: z.boolean().optional(),
  stopped: roundStopped.or(z.enum(["refused", "failed", "stale"])).nullable(), partial: z.literal(true).optional(),
  undo: undo.nullish(),
});
const space = z.object({ id: z.string(), slug: z.string(), layer: z.enum(["org", "user"]) });
const personalDetail = z.object({ tidy: entry, space });

const round = z.object({
  id: z.string(), at: z.string(), copies: count, skipped: count, counts, costUsd: z.number().nullable(),
  unknownUsage: count.optional(), stopped: roundStopped.nullable(), partial: z.literal(true).optional(), undo: undo.nullish(),
});
const layers = z.object({ layers: z.array(z.object({ lastRound: z.object({ id: z.string() }).passthrough().nullish() })) });

function readTidyResult<T>(schema: z.ZodType<T>, result: unknown): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) throw new CliError("LittleDB returned an unexpected memory tidy response.");
  return parsed.data;
}

export function tidyClaimReceipt(json: string): string {
  return JSON.stringify(readTidyResult(claim, JSON.parse(json)));
}

export function tidyList(json: string, groups: MemoryGroups) {
  const result = readTidyResult(selectedCopy.partial().extend({ tidies: z.array(entry) }), JSON.parse(json));
  if (result.groups && !groupsAgree(result.groups, groups)) throw new CliError("LittleDB did not confirm the selected memory copy.");
  return json;
}

export function showTidy(json: string): string {
  const result: unknown = JSON.parse(json);
  const detail = readTidyResult(z.object({ space }), result);
  // Only shared detail can include selectors and memory revisions. Project the personal view
  // onto the documented fields so extra response fields can't reach terminal output.
  if (detail.space.layer === "user") return JSON.stringify(readTidyResult(personalDetail, result));
  readTidyResult(selectedCopy.extend({ space, tidy: entry }), result);
  return json;
}

export function showTidyRound(json: string, id: string): string {
  const result = readTidyResult(layers, JSON.parse(json));
  const found = result.layers.find(layer => layer.lastRound?.id === id)?.lastRound;
  if (!found) throw new CliError("That round is not the latest round of any layer you can read.");
  return JSON.stringify(readTidyResult(round, found));
}

export function tidyUndoReceipt(json: string, round: boolean): string {
  return JSON.stringify(readTidyResult(round ? roundUndoCounts : undoCounts, JSON.parse(json)));
}
