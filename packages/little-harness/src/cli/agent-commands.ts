import { createInterface } from "node:readline";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolSet } from "ai";
import type { CliIo } from "../cli-core.js";
import {
  discoverConnectors,
  loadConnectorDescriptor,
  loadConnectorToolExtensions,
} from "../connectors/discovery.js";
import {
  applyConnectorToolPolicy,
  resolveConnectorTools,
  type ConnectorToolPolicy,
} from "../connectors/tool-extensions.js";
import { rejectReservedDiscoveredToolNames } from "../workspace/tool-name-policy.js";
import { loadHarness, loadWorkspace } from "../workspace/index.js";
import { DEFAULT_PROVIDER, scaffoldAgent as writeAgent } from "./agent-scaffold.js";
import {
  providerEnvVars,
  resolveProvider,
  type ProviderDefinition,
} from "./provider-catalog.js";
import { runRepl } from "./repl.js";
import { providerDependency, scaffoldDependencyVersions } from "./scaffold-versions.js";

function cwdOf(io: CliIo): string {
  return io.cwd ?? process.cwd();
}
async function out(io: CliIo, text: string): Promise<void> {
  await (io.stdout ?? ((t: string) => void process.stdout.write(t)))(text);
}
async function err(io: CliIo, text: string): Promise<void> {
  await (io.stderr ?? ((t: string) => void process.stderr.write(t)))(text);
}
function positionals(args: readonly string[]): string[] {
  return args.filter((a) => !a.startsWith("-"));
}

function wantsHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

const NEW_USAGE = "Usage: little-harness new <name> [--provider <provider>] [--model <model>] [--force]";

export async function newCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (wantsHelp(args)) {
    await out(io, `${NEW_USAGE}\n`);
    return 0;
  }
  let parsed: AgentArgs;
  try {
    parsed = parseAgentArgs(args);
  } catch (error) {
    await err(io, `${error instanceof Error ? error.message : String(error)}\n${NEW_USAGE}\n`);
    return 1;
  }
  const name = parsed.positionals[0];
  if (name === undefined) {
    await err(io, `${NEW_USAGE}\n`);
    return 1;
  }
  try {
    const provider = resolveProvider(parsed.provider ?? DEFAULT_PROVIDER);
    const { agentsDir } = await loadWorkspace(cwdOf(io));
    const created = await writeAgent(agentsDir, name, {
      force: parsed.force,
      provider: provider.id,
      ...(parsed.model === undefined ? {} : { model: parsed.model }),
    });
    const dependenciesChanged = await addRuntimeDependencies(cwdOf(io), provider);
    try {
      await writeFile(join(cwdOf(io), "little-harness.json"), `${JSON.stringify({ agents: "agents" }, null, 2)}\n`, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await out(io, `Created agent '${name}' (${created.length} files). Try: little-harness test ${name}\n${dependenciesChanged ? "Next: pnpm install\n" : ""}`);
    return 0;
  } catch (error) {
    await err(io, `${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

type AgentArgs = {
  positionals: string[];
  provider?: string;
  model?: string;
  force: boolean;
};

function parseAgentArgs(args: readonly string[]): AgentArgs {
  const parsed = parseKnownOptions(args, new Set(["provider", "model"]), new Set(["force"]));
  return {
    positionals: parsed.positionals,
    ...(parsed.options.provider === undefined ? {} : { provider: parsed.options.provider }),
    ...(parsed.options.model === undefined ? {} : { model: parsed.options.model }),
    force: parsed.flags.has("force"),
  };
}

/** Parse `--name value` / `--name=value` options and boolean `--flag`s; any other option is an error. */
export function parseKnownOptions(
  args: readonly string[],
  valueOptions: ReadonlySet<string>,
  flagOptions: ReadonlySet<string> = new Set(),
): {
  positionals: string[];
  options: Record<string, string | undefined>;
  flags: Set<string>;
} {
  const positionals: string[] = [];
  const options: Record<string, string | undefined> = {};
  const flags = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    const eqIndex = arg.indexOf("=");
    const key = arg.slice(2, eqIndex === -1 ? undefined : eqIndex);
    if (valueOptions.has(key)) {
      const value = eqIndex === -1 ? args[index + 1] : arg.slice(eqIndex + 1);
      if (!value || value.startsWith("-")) throw new Error(`--${key} requires a value.`);
      options[key] = value;
      if (eqIndex === -1) index += 1;
      continue;
    }
    if (!flagOptions.has(key) || eqIndex !== -1) {
      throw new Error(`Unknown option: ${arg}`);
    }
    flags.add(key);
  }

  return { positionals, options, flags };
}

async function addRuntimeDependencies(root: string, provider: ProviderDefinition): Promise<boolean> {
  const providerPackage = providerDependency(provider);

  const packagePath = join(root, "package.json");
  let packageJson: Record<string, unknown>;
  try {
    packageJson = JSON.parse(await readFile(packagePath, "utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  const dependencies = isRecord(packageJson.dependencies) ? packageJson.dependencies : {};
  const dev = isRecord(packageJson.devDependencies) ? packageJson.devDependencies : {};
  const peer = isRecord(packageJson.peerDependencies) ? packageJson.peerDependencies : {};
  const versions = scaffoldDependencyVersions();
  const required: Record<string, string> = {
    "@little-stack/harness": versions.littleHarness,
    ai: versions.ai,
    zod: versions.zod,
  };
  if (providerPackage) required[providerPackage[0]] = providerPackage[1];
  let changed = false;
  for (const [name, version] of Object.entries(required)) {
    if (dependencies[name] === undefined && dev[name] === undefined && peer[name] === undefined) {
      dependencies[name] = version;
      changed = true;
    }
  }
  if (changed) {
    packageJson.dependencies = dependencies;
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  }
  return changed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ConnectorReplTools = {
  /** Descriptor tools merged with folder extensions — the raw set handed to the REPL/streamHarness. */
  connectorTools: ToolSet;
  toolPolicy?: ConnectorToolPolicy;
  kind: string;
  /** The model-facing tool names after execute-filtering and the descriptor's allow/deny policy. */
  toolNames: string[];
};

/**
 * Reproduce the exact per-connector toolset a `load*Connector` run presents, for the REPL and for
 * `test --connector`'s printed inventory. Mirrors the loaders' `mergeConnectorTools`:
 * descriptor-carried tools (validated against the reserved-name policy) FIRST, then
 * folder-discovered `connectors/<id>/tools/*` extensions (which win per name). The merged set is
 * execute-filtered by `resolveConnectorTools` and narrowed by the descriptor's allow/deny policy to
 * compute the printed inventory, while the raw merged set is what the REPL forwards as
 * `connectorTools`. Previously this omitted the descriptor's own `tools`, so descriptor-carried
 * tools never appeared in the inventory or the REPL.
 */
export async function resolveConnectorReplTools(
  agentDir: string,
  connectorId: string,
  baseTools: ToolSet,
): Promise<ConnectorReplTools> {
  const descriptor = await loadConnectorDescriptor(agentDir, connectorId);
  const descriptorTools = descriptor.tools;
  if (descriptorTools !== undefined) {
    rejectReservedDiscoveredToolNames(Object.keys(descriptorTools));
  }
  const folderExtensions = await loadConnectorToolExtensions(agentDir, connectorId, baseTools);
  const connectorTools: ToolSet = { ...(descriptorTools ?? {}), ...folderExtensions };
  const resolvedTools = applyConnectorToolPolicy(
    resolveConnectorTools(baseTools, connectorTools),
    descriptor.toolPolicy,
  );
  return {
    connectorTools,
    ...(descriptor.toolPolicy === undefined ? {} : { toolPolicy: descriptor.toolPolicy }),
    kind: descriptor.kind,
    toolNames: Object.keys(resolvedTools).sort(),
  };
}

export async function testCommand(args: readonly string[], dataDir: string, io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parseKnownOptions>;
  try {
    parsed = parseKnownOptions(args, new Set(["connector"]));
  } catch (error) {
    await err(io, `${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const name = parsed.positionals[0];
  if (name === undefined) {
    await err(io, "Usage: little-harness test <name> [--connector <id>]\n");
    return 1;
  }
  const { agents } = await loadWorkspace(cwdOf(io));
  const agent = agents.find((a) => a.name === name);
  if (agent === undefined) {
    const available = agents.map((a) => a.name).join(", ") || "(none)";
    await err(io, `Unknown agent '${name}'. Available: ${available}\n`);
    return 1;
  }
  const harness = await loadHarness(agent.dir, { dataDir: resolve(cwdOf(io), dataDir) });
  const replOpts: Parameters<typeof runRepl>[3] = {};
  const connectorId = parsed.options.connector;
  if (connectorId !== undefined) {
    try {
      const inventory = await resolveConnectorReplTools(agent.dir, connectorId, harness.config.tools);
      replOpts.connectorTools = inventory.connectorTools;
      if (inventory.toolPolicy !== undefined) {
        replOpts.toolPolicy = inventory.toolPolicy;
      }
      await out(
        io,
        `Connector '${connectorId}' (${inventory.kind}) tools: ${inventory.toolNames.length > 0 ? inventory.toolNames.join(", ") : "(none)"}\n`,
      );
    } catch (error) {
      await err(io, `${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  await out(io, `Chatting with '${name}'. Type :exit to quit, :reset to clear the conversation.\n`);
  await runRepl(harness, io, readLineFromStdin(), replOpts);
  return 0;
}

export async function connectorsCommand(args: readonly string[], _dataDir: string, io: CliIo): Promise<number> {
  const name = positionals(args)[0];
  if (name === undefined) {
    await err(io, "Usage: little-harness connectors <name>\n");
    return 1;
  }
  const { agents } = await loadWorkspace(cwdOf(io));
  const agent = agents.find((a) => a.name === name);
  if (agent === undefined) {
    const available = agents.map((a) => a.name).join(", ") || "(none)";
    await err(io, `Unknown agent '${name}'. Available: ${available}\n`);
    return 1;
  }

  const skipped: Array<{ id: string; path: string; error: unknown }> = [];
  let discovered: Awaited<ReturnType<typeof discoverConnectors>>;
  try {
    // A flat `connectors/<id>.ts` helper that fails to load is skipped (not fatal) and reported
    // here; a broken nested connector folder is a hard error that rejects and exits non-zero.
    discovered = await discoverConnectors(agent.dir, { onSkip: (entry) => skipped.push(entry) });
  } catch (error) {
    await err(io, `${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  if (discovered.length === 0) {
    await out(io, `No connectors found for '${name}'.\n`);
  } else {
    await out(io, `Connectors for '${name}':\n`);
    for (const connector of discovered) {
      await out(io, `  ${connector.id}  ${connector.kind}  ${connector.path}\n`);
    }
  }

  if (skipped.length > 0) {
    await out(io, `\nSkipped connector candidates:\n`);
    for (const entry of skipped) {
      const reason = entry.error instanceof Error ? entry.error.message : String(entry.error);
      await out(io, `  ${entry.id}  ${entry.path}  ${reason}\n`);
    }
  }

  return 0;
}

export function readLineFromStdin(): () => Promise<string | null> {
  const rl = createInterface({ input: process.stdin });
  const iterator = rl[Symbol.asyncIterator]();
  return async () => {
    const { value, done } = await iterator.next();
    if (done === true) {
      rl.close();
      return null;
    }
    return value as string;
  };
}
