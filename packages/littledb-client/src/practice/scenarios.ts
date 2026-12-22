import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const identifier = z.string().max(200).regex(/^\w[\w.-]*$(?!\s)/u);
const checkPath = z.string().regex(/^(?:reply|(?:output|facts)(?:\.[\w-]+)+)$(?!\s)/u);
const check = z.union([
  z.strictObject({ path: checkPath, equals: z.json() }),
  z.strictObject({ path: checkPath, contains: z.json() }),
  z.strictObject({ path: checkPath, notContains: z.json() }),
  z.strictObject({ path: checkPath, matches: z.string().refine(value => {
    try { new RegExp(value, "u"); return true; } catch { return false; }
  }) }),
]);

export const scenario = z.strictObject({
  id: identifier,
  user: identifier.refine(value => value.startsWith("practice-") && value.length > "practice-".length),
  turns: z.array(z.string()).min(1),
  params: z.record(z.string(), z.json()).optional(),
  expect: z.array(check),
  comment: z.string().max(4000).refine(value => value.trim().length > 0),
  outcome: z.string().min(1).max(200).optional(),
  silent: z.boolean().optional(),
});

export type PracticeScenario = z.infer<typeof scenario>;
export type PracticeCheck = z.infer<typeof check>;

function parseScenario(value: unknown, where: string, seen: Set<string>): PracticeScenario {
  const parsed = scenario.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    throw new Error(`Invalid practice scenario at ${where}${field ? ` (${field})` : ""}.`);
  }
  if (seen.has(parsed.data.id)) throw new Error(`Duplicate practice scenario id at ${where}.`);
  seen.add(parsed.data.id);
  return parsed.data;
}

export function validateScenarios(values: readonly PracticeScenario[]): PracticeScenario[] {
  const seen = new Set<string>();
  return values.map((value, index) => parseScenario(value, `item ${index + 1}`, seen));
}

/** Read a UTF-8 JSONL file and report refusals by physical line number. */
export async function readScenarios(path: string | URL): Promise<PracticeScenario[]> {
  const lines = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const seen = new Set<string>();
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    const where = `line ${index + 1}`;
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error(`Invalid practice JSON at ${where}.`); }
    return [parseScenario(value, where, seen)];
  });
}

export function passesCheck(result: object, check: PracticeCheck): boolean {
  let value: unknown = result;
  for (const segment of check.path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, segment)) return false;
    value = (value as Record<string, unknown>)[segment];
  }
  if ("equals" in check) return isDeepStrictEqual(value, check.equals);
  if ("matches" in check) return typeof value === "string" && new RegExp(check.matches, "u").test(value);
  const needle = "contains" in check ? check.contains : check.notContains;
  const contains = Array.isArray(value) ? value.some(item => isDeepStrictEqual(item, needle))
    : typeof value === "string" && typeof needle === "string" ? value.includes(needle) : undefined;
  return contains !== undefined && ("contains" in check ? contains : !contains);
}
