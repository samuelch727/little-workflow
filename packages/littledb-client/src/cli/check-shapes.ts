import type { BundleResult } from "../agents/bundle/index.js";
import { ShapeCheckResponseSchema, type ShapeCheckRequest, type ShapeHash } from "../contract.js";
import { normalizeShape, shapeHash } from "../output-shape.js";
import { CliError } from "./auth.js";

export const shapeCheckUsage = "check [folder] [--name <agent>] [--project <slug>] [--fail-on-breaking]";

function pathLabel(path: string): string {
  return path === "" ? "(root)" : JSON.stringify(path);
}

/** Compare the same local declarations that deploy reads, under their project subject names. */
export async function checkShapes(
  bundle: Pick<BundleResult, "name" | "manifest">,
  compare: (body: ShapeCheckRequest) => Promise<unknown>,
  write: (line: string) => void,
): Promise<boolean> {
  const subjects: ShapeCheckRequest["subjects"][number][] = [];
  const harness = bundle.manifest.shapes?.harness;
  if (harness !== undefined) subjects.push({ subject: `harness:${bundle.name}`, shapes: harness });
  for (const [slug, sides] of Object.entries(bundle.manifest.shapes?.workflows ?? {})) {
    subjects.push({ subject: `workflow:${slug}`, shapes: { workflow: sides } });
  }
  if (subjects.length === 0) {
    write("No declared shapes to check.");
    return false;
  }

  const expected = new Map<string, ShapeHash>();
  const subjectRows = subjects.map(({ subject, shapes }) => ({
    subject,
    shapes: Object.fromEntries(Object.entries(shapes).map(([key, sides]) => {
      const pair = Object.fromEntries((["input", "output"] as const).flatMap((side) => {
        const schema = sides[side];
        if (schema === undefined) return [];
        expected.set(JSON.stringify([subject, key, side]), shapeHash(schema));
        return [[side, normalizeShape(schema)]];
      }));
      return [key, pair];
    })),
  }));
  const parsed = ShapeCheckResponseSchema.safeParse(await compare({ subjects: subjectRows }));
  if (!parsed.success) throw new CliError("LittleDB returned an invalid shape check response.");

  for (const result of parsed.data.results) {
    const key = JSON.stringify([result.subject, result.key, result.side]);
    if (!expected.has(key) ||
      (result.localHash !== expected.get(key) && !(result.kind === "unknown" && result.localHash === null))) {
      throw new CliError("LittleDB returned an unexpected result for a local shape.");
    }
    expected.delete(key);
  }
  if (expected.size > 0) throw new CliError("LittleDB did not return every requested shape comparison.");

  for (const result of parsed.data.results) {
    const reason = result.reason === undefined ? "" : ` (${result.reason})`;
    write(`${result.subject} ${JSON.stringify(result.key)} ${result.side}: ${result.kind}${reason}`);
    for (const { path, change } of result.differences) write(`  ${pathLabel(path)}: ${change}`);
    for (const { datasetId, itemId } of result.affectedTests) {
      write(`  Affected test: dataset ${JSON.stringify(datasetId)}, item ${JSON.stringify(itemId)}`);
    }
    for (const { evaluatorId, removedPaths } of result.affectedEvals) {
      write(`  Affected eval: ${JSON.stringify(evaluatorId)} (${removedPaths.map(pathLabel).join(", ")})`);
    }
  }
  return parsed.data.results.some(({ kind }) => kind === "breaking");
}
