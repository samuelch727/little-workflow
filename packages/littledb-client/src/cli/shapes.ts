import { ShapeHistoryResponseSchema } from "../contract.js";
import { CliError } from "./auth.js";

export const shapesUsage = "shapes <agent|workflow:slug> [--project <slug>] [--json]";

export async function runShapes(
  args: string[],
  flags: Record<string, string>,
  missingValues: ReadonlySet<string>,
  read: (path: string) => Promise<unknown>,
  out: (line: string) => void,
  writeJson: (value: unknown) => void,
): Promise<void> {
  const [subject] = args;
  if (args.length !== 1 || !subject?.trim() || subject === "." || subject === "..") {
    throw new CliError(`Usage: littledb ${shapesUsage}`);
  }
  const allowed = ["url", "littledb-url", "key", "project", "json"];
  for (const [flag, value] of Object.entries(flags)) {
    if (!allowed.includes(flag)) throw new CliError(`Unknown flag --${flag}. See littledb shapes --help.`);
    if (missingValues.has(flag) || !value.trim()) throw new CliError(`--${flag} needs a value.`);
  }
  if (flags.json !== undefined && flags.json !== "true") throw new CliError("--json takes no value.");

  const response = await read(`/subjects/${encodeURIComponent(subject)}/output-shapes`);
  if (flags.json === "true") return writeJson(response);

  const parsed = ShapeHistoryResponseSchema.safeParse(response);
  if (!parsed.success) throw new CliError("LittleDB returned an invalid output shape history.");
  const { heads, changes } = parsed.data;
  out(heads.length ? "Current shapes" : "No current shapes.");
  for (const head of heads) {
    const branch = head.branch === undefined ? "" : ` (${JSON.stringify(head.branch)})`;
    out(`  ${JSON.stringify(head.key)} ${head.side}${branch} ${head.hash.slice(0, 19)} since ${new Date(head.seenAt).toISOString()}`);
  }
  out(changes.length ? "Changes" : "No shape changes.");
  for (const change of changes) {
    const environment = change.production ? "" : " (non-production)";
    out(`  ${new Date(change.at).toISOString()} ${change.kind} ${JSON.stringify(change.key)} ${change.side}${environment}`);
    for (const difference of change.differences) {
      const field = difference.path === "" ? "(root)" : JSON.stringify(difference.path);
      out(`    ${field}: ${difference.change.replaceAll("_", " ")}`);
    }
    if (change.impact) {
      out(`    Affected tests: ${change.impact.affectedTests.length}, affected evals: ${change.impact.affectedEvals.length}`);
    }
  }
}
