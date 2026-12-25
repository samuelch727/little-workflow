import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError } from "./auth.js";
import { ModeOnlyAgent, requestApproval } from "./approvals.js";
import { ApiError } from "./service-api.js";

export const codeEditingUsage =
  "agents code-editing <agent> [--mode off|propose|automatic] [--project <slug>]\n  " +
  "agents code-editing <agent> [--mode off|propose] [--surface <id>]... [--tool <name>]... [--all-callable-tools] [--project <slug>]\n  " +
  "agents code-editing <agent> --mode automatic [--tool <name>... | --all-callable-tools] [--reason <text>] [--no-wait] [--project <slug>]";
type Request = (flags: Record<string, string>, method: string, path: string, body?: unknown) => Promise<unknown>;

const currentSettings = z.object({
  eligible: z.literal(true),
  installationId: z.string().min(1),
  deploymentSequence: z.number().int().positive(),
  configured: z.object({ surfaces: z.array(z.string()), callableTools: z.array(z.string()) }),
  options: z.object({
    surfaces: z.array(z.object({ id: z.string(), available: z.boolean() })),
    tools: z.array(z.object({ name: z.string(), callable: z.boolean() })),
  }),
  canChange: z.boolean(),
});

/** An agent whose code LittleDB changes in its folder takes a mode and nothing else. */
const folderSettings = z.object({ eligible: z.literal(true), folder: z.literal(true), canChange: z.boolean() });

function requireChange(canChange: boolean) {
  if (!canChange) throw new CliError("Use littledb login with project settings access. Only an owner can widen Code changes.");
}

export async function runCodeEditing(argv: string[], request: Request, out: (line: string) => void) {
  const usage = `Usage: littledb ${codeEditingUsage}`;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      url: { type: "string" }, "littledb-url": { type: "string" }, key: { type: "string" },
      project: { type: "string" }, verbose: { type: "boolean" }, mode: { type: "string" },
      surface: { type: "string", multiple: true }, tool: { type: "string", multiple: true },
      "all-callable-tools": { type: "boolean" }, reason: { type: "string" }, "no-wait": { type: "boolean" },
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
    if (seen.has(token.name) && token.name !== "surface" && token.name !== "tool") throw new CliError(usage);
    seen.add(token.name);
  }
  const { mode, surface, tool, "all-callable-tools": all, verbose: _verbose, reason, "no-wait": noWait, ...flags } = values;
  const path = `/subjects/${encodeURIComponent(`harness:${agent}`)}/code-editing`;
  const setFolder = async (at: Record<string, string>) => {
    if (surface || tool || all) throw new CliError("This agent takes only a mode. Its code can use what your own code declares, so leave out surfaces and tools.");
    out(JSON.stringify(await request(at, "PUT", path, { mode }).catch(widening), null, 2));
  };
  if (mode === "automatic") {
    if (surface || flags.url || flags["littledb-url"] || flags.key || (all && tool)) throw new CliError(usage);
    return requestApproval({ project: flags.project, noWait, write: out }, [{ agent, tools: all ? "all" : tool }], reason).catch(error => {
      if (!(error instanceof ModeOnlyAgent)) throw error;
      return setFolder({ ...error.project !== undefined && { project: error.project } });
    });
  }
  if (reason !== undefined || noWait) throw new CliError(usage);
  if (mode !== undefined && mode !== "off" && mode !== "propose") throw new CliError(usage);
  if (mode !== "propose" && (surface || tool || all)) throw new CliError("Surface and tool options require --mode propose.");
  if (all && tool) throw new CliError("Choose either --tool or --all-callable-tools.");
  if ([surface, tool].some(list => list && new Set(list).size !== list.length)) {
    throw new CliError("Choose distinct surfaces and tools.");
  }

  const state = await request(flags, "GET", path);
  if (mode === undefined) return out(JSON.stringify(state, null, 2));
  const folder = folderSettings.safeParse(state).data;
  if (folder) {
    requireChange(folder.canChange);
    return setFolder(flags);
  }

  const current = currentSettings.safeParse(state);
  if (!current.success) throw new CliError("Choose an eligible managed agent with current deployment settings.");
  const { installationId, deploymentSequence, configured, options, canChange } = current.data;
  requireChange(canChange);
  const surfaces = mode === "off" ? [] : surface ?? configured.surfaces;
  if (mode === "propose" && !surfaces.length) throw new CliError("Choose at least one --surface for Propose.");
  if (surface?.some(id => !options.surfaces.some(s => s.id === id && s.available))) {
    throw new CliError("Choose an available surface from the agent's Code changes settings.");
  }
  const callable = options.tools.filter(t => t.callable).map(t => t.name);
  if (tool?.some(name => !callable.includes(name))) throw new CliError("Choose only tools marked callable for this agent.");
  const callableTools = mode === "off" ? [] : all ? callable : tool ?? configured.callableTools;
  out(JSON.stringify(await request(flags, "PUT", path, {
    installationId, deploymentSequence, codeEditing: { mode, surfaces, callableTools },
  }).catch(widening), null, 2));
}

function widening(error: unknown): never {
  if (error instanceof ApiError) {
    if (error.apiCode === "owner_required") throw new CliError("A project owner must sign in to widen Code changes.");
    if (error.status === 409 && !/rollout/i.test(error.message)) {
      throw new CliError(`${error.message} A promotion may have changed the deployment. Check the current settings and run the command again.`);
    }
  }
  throw error;
}
