import { parseArgs } from "node:util";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError } from "./auth.js";
import { ApiError } from "./service-api.js";

export const codeEditingUsage = "agents code-editing <agent> [--mode off|propose|automatic] [--project <slug>]";
type Request = (flags: Record<string, string>, method: string, path: string, body?: unknown) => Promise<unknown>;

export async function runCodeEditing(argv: string[], request: Request, out: (line: string) => void) {
  const usage = `Usage: littledb ${codeEditingUsage}`;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      url: { type: "string" }, "littledb-url": { type: "string" }, key: { type: "string" },
      project: { type: "string" }, verbose: { type: "boolean" }, mode: { type: "string" },
    } });
  } catch {
    throw new CliError(usage);
  }
  const { positionals, tokens, values } = parsed;
  const [command, action, agent] = positionals;
  if (command !== "agents" || action !== "code-editing" || positionals.length !== 3 || !agent) throw new CliError(usage);
  if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (token.value?.trim() === "") throw new CliError(`--${token.name} needs a value.`);
    if (seen.has(token.name)) throw new CliError(usage);
    seen.add(token.name);
  }
  const { mode, verbose: _verbose, ...flags } = values;
  if (mode !== undefined && !["off", "propose", "automatic"].includes(mode)) throw new CliError(usage);
  const path = `/subjects/${encodeURIComponent(`harness:${agent}`)}/code-editing`;
  const answer = mode === undefined ? request(flags, "GET", path) : request(flags, "PUT", path, { mode }).catch(widening);
  out(JSON.stringify(await answer, null, 2));
}

function widening(error: unknown): never {
  if (error instanceof ApiError && error.apiCode === "owner_required") throw new CliError("A project owner must sign in to widen Code changes.");
  throw error;
}
