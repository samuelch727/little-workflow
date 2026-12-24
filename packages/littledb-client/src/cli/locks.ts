import { z } from "zod";
import { CliError } from "./auth.js";

/** A lock is a guardrail that keeps files or settings of the agent's folder as they are. */
export const guardrailRows = z.object({ guardrails: z.array(z.object({
  id: z.string().min(1), subject: z.string().nullable(), status: z.string(), checks: z.record(z.string(), z.unknown()),
})) });
type Row = z.output<typeof guardrailRows>["guardrails"][number];

const protectedFiles = z.object({ protect: z.object({ files: z.array(z.string()) }) });

export function lockedFiles({ checks }: Pick<Row, "checks">): string[] {
  return protectedFiles.safeParse(checks).data?.protect.files ?? [];
}

/** LittleDB checks the rest of the path. This catches a file name from the developer's own project. */
export function lockPath(path: string): string {
  if (path.startsWith("agent/")) return path;
  throw new CliError("Name a file, a folder or a setting in the agent's folder, such as agent/prompt.md, agent/skills/ or agent/settings.json#model.");
}

/** Take one path out of the locks that hold it: a lock on nothing else goes away, any other keeps the rest. */
export function unlockAction(rows: readonly Row[], path: string, subject: string | undefined) {
  const held = rows.filter(row => row.status !== "off" && lockedFiles(row).includes(path));
  const row = held.find(row => row.subject === (subject ?? null));
  const where = subject ?? "every agent of the project";
  if (!row) {
    if (subject && held.some(row => row.subject === null)) {
      throw new CliError(`${path} is locked on every agent of the project. Leave out --subject to unlock it on all of them.`);
    }
    throw new CliError(`No lock on exactly ${path} for ${where}. See the locks with guardrails list.`);
  }
  const target = `/v1/guardrails/${row.id}`;
  const { protect, ...others } = row.checks as { protect: { files: string[] } & Record<string, unknown> } & Record<string, unknown>;
  const { files, ...words } = protect;
  const rest = files.filter(file => file !== path);
  const holds = (value: unknown) => Array.isArray(value) ? value.length > 0 : value != null;
  const keepsWords = Object.values(words).some(holds);
  if (!rest.length && !keepsWords && !Object.values(others).some(holds)) return { method: "DELETE", path: target, body: {} };
  const kept = { ...words, ...(rest.length && { files: rest }) };
  return { method: "PATCH", path: target, body: { checks: { ...others, ...((rest.length || keepsWords) && { protect: kept }) } } };
}
