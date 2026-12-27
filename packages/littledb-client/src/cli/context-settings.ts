import { readFile } from "node:fs/promises";
import { CliError } from "./auth.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { modelApprovalFlags, type SaveAgentModels } from "./agent-models.js";

export const modelLimitsUsage = "models limits [--json]";
export const modelLimitUsage = `models limit <provider/model> [--context <tokens|auto>] [--output <tokens|auto>] ${modelApprovalFlags}`;
export const contextUsage = "context [--agent <name>] [--json]";
export const contextSetUsage = "context set [--agent <name>] [--compress-at <tokens|N%>] [--prepare-at <tokens|N%|off>] [--keep <tokens>] [--summaries on|off] [--summary-model <id|same>] [--summary-instructions <text|none> | --summary-instructions-file <path>] [--max-summary-cost <usd>] [--max-output <tokens|none>] [--off|--inherit]";

const helpText = {
  [modelLimitsUsage]: "Show each allowed model's context window, output limit, and sources.",
  [modelLimitUsage]: "Set at least one model limit. Use auto to clear that override. With a terminal sign-in, a person approves it in the browser.",
  [contextUsage]: "Show the project or agent context policy, output cap, and their sources.",
  [contextSetUsage]: [
    "Change the named settings. Use --off to turn compression off, --inherit alone to clear the policy and output cap, or --max-output none to clear only the project output cap.",
    "Use --prepare-at off to disable early preparation. Agents with MCP servers currently summarize only at the compression point.",
    "Use --summary-model same for the agent's own model. A summary model ID must be on the project's model list and available to the organization. If the gateway refuses it at runtime (for example, if the cell does not offer Claude on credits), the agent's own model writes the summary.",
    "Use --summary-instructions none to clear extra instructions, or --summary-instructions-file to read them from a UTF-8 file. Instructions can be up to 4,000 characters.",
  ].join("\n"),
};

export const contextSettingsHelp = (usage: keyof typeof helpText) =>
  `Usage: littledb ${usage}\n${helpText[usage]}`;

type Flags = Record<string, string>;
type Request = <T>(flags: Flags, method: string, path: string, body?: unknown, options?: { errorDetails?: boolean }) => Promise<T>;
type Output = (line: string) => void;

type Compression = {
  compressAt?: number | string;
  prepareAt?: number | string | false;
  keepRecentTokens?: number;
  summaries?: boolean;
  summaryModel?: string;
  summaryInstructions?: string;
  maxSummaryCostUsdPerChat?: number;
};
type ContextPolicy = false | Compression;
type ContextSettings = {
  contextPolicy?: ContextPolicy | null;
  maxOutputTokens?: number | null;
};
type Source = "agent" | "project" | "default";
type EffectiveContext = {
  contextPolicy: ContextPolicy;
  contextFrom: Source;
  maxOutputTokens: number | null;
  maxOutputFrom: Source;
  prepareAtFrom?: Source;
  summaryModelFrom?: Source;
  summaryInstructionsFrom?: Source;
  preparation?: { tokens: number | false; reason?: "prepare_point_not_below_compress_point" };
};
type AgentContext = { agent: ContextSettings; effective: EffectiveContext };

type Limit = { tokens: number; source: string; checkedAt: string; url?: string };
type Limits = { context: Limit; output?: Limit };
type ModelLimits = Limits & { fetched?: Limits };

export type ModelSetting = {
  id: string;
  paidBy: "key" | "credits";
  sweep: boolean;
  contextTokens?: number;
  outputTokens?: number;
};
export type ModelSettingsView = {
  settings: (ContextSettings & { agentModels?: { default?: string | null; newModelCheck?: boolean } }) | null;
  contextSettings?: { effective: EffectiveContext };
  agentModels: { choices: (ModelSetting & { limits?: ModelLimits })[] };
};

// GET choices carry display data too. Keep only fields accepted by PATCH /settings.
export function modelSetting({ id, paidBy, sweep, contextTokens, outputTokens }: ModelSetting): ModelSetting {
  return {
    id, paidBy, sweep,
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
}

export const isModelId = (value: string) => /^[a-z0-9][a-z0-9-]*\/\S+$/i.test(value);

function checkFlags(flags: Flags, allowed: string[]) {
  for (const flag of Object.keys(flags)) {
    if (!["url", "key", "project", "littledb-url", ...allowed].includes(flag)) {
      throw new CliError(`Unknown flag --${flag}. See littledb help.`);
    }
  }
}

function booleanFlag(flags: Flags, flag: string): boolean {
  if (flags[flag] === undefined) return false;
  if (flags[flag] !== "true") throw new CliError(`--${flag} takes no value.`);
  return true;
}

function tokens(flag: string, value: string, min = 1): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < min) {
    throw new CliError(`--${flag} needs a whole token count of at least ${min}.`);
  }
  return count;
}

function overrideTokens(flag: string, value: string): number | null {
  return value === "auto" ? null : tokens(flag, value);
}

function showLimit(limit: Limit | undefined): string {
  if (!limit) return "unknown";
  const { tokens, source, checkedAt, url } = limit;
  return `${tokens} tokens (${source}, checked ${checkedAt}${url === undefined ? "" : `, ${url}`})`;
}

export async function runModelLimits(args: string[], flags: Flags, api: Request, save: SaveAgentModels, out: Output): Promise<void> {
  const [action, id] = args;
  if (action === "limits") {
    if (args.length !== 1) throw new CliError(`Usage: littledb ${modelLimitsUsage}`);
    checkFlags(flags, ["json"]);
    const json = booleanFlag(flags, "json");
    const { agentModels } = await api<ModelSettingsView>(flags, "GET", "/settings");
    const models = agentModels.choices.map(({ id, limits }) => {
      if (!limits?.context) throw new CliError("This LittleDB server does not report model limits.");
      return { id, limits };
    });
    if (json) return out(JSON.stringify(models, null, 2));
    for (const { id, limits } of models) {
      out(id);
      out(`  Context window  ${showLimit(limits.context)}`);
      out(`  Output limit    ${showLimit(limits.output)}`);
      if (limits.fetched) {
        out(`  Auto context    ${showLimit(limits.fetched.context)}`);
        out(`  Auto output     ${showLimit(limits.fetched.output)}`);
      }
    }
    return;
  }

  if (args.length !== 2 || !id || (flags.context === undefined && flags.output === undefined)) {
    throw new CliError(`Usage: littledb ${modelLimitUsage}`);
  }
  if (!isModelId(id)) throw new CliError("Name the model as provider/model, such as deepseek/deepseek-flash.");
  checkFlags(flags, ["context", "output", "reason", "no-wait"]);
  const overrides = {
    ...(flags.context === undefined ? {} : { contextTokens: overrideTokens("context", flags.context) }),
    ...(flags.output === undefined ? {} : { outputTokens: overrideTokens("output", flags.output) }),
  };
  if (overrides.contextTokens != null && overrides.contextTokens > 10_000_000) {
    throw new CliError("--context must be at most 10000000 tokens.");
  }

  const { settings, agentModels } = await api<ModelSettingsView>(flags, "GET", "/settings");
  if (!agentModels.choices.some((choice) => choice.id === id)) {
    throw new CliError(`${id} is not on the project's model list. See littledb models limits.`);
  }
  const models = agentModels.choices.map((choice) => ({
    ...modelSetting(choice),
    ...(choice.id === id ? overrides : {}),
  }));
  const stored = settings?.agentModels;
  const saved = await save(flags, {
    ...(stored?.default === undefined ? {} : { default: stored.default }),
    ...(stored?.newModelCheck === undefined ? {} : { newModelCheck: stored.newModelCheck }),
    models,
  });
  if (saved) out(`Updated model limits for ${id}.`);
}

function compressionPoint(flag: "compress-at" | "prepare-at", value: string): number | string {
  if (/^(?:[1-9]\d?(?:\.\d)?|100(?:\.0)?)%$/.test(value)) return value;
  if (value.endsWith("%")) throw new CliError(`--${flag} needs a percentage from 1% to 100%, with up to one decimal place.`);
  return tokens(flag, value);
}

async function policyUpdates(flags: Flags, missingValues: ReadonlySet<string>): Promise<Compression> {
  const updates: Compression = {};
  for (const flag of ["prepare-at", "summary-model", "summary-instructions", "summary-instructions-file"]) {
    if (missingValues.has(flag)) throw new CliError(`--${flag} needs a value.`);
  }
  const compressAt = flags["compress-at"];
  if (compressAt !== undefined) updates.compressAt = compressionPoint("compress-at", compressAt);
  const prepareAt = flags["prepare-at"];
  if (prepareAt !== undefined) {
    updates.prepareAt = prepareAt === "off" ? false : compressionPoint("prepare-at", prepareAt);
  }
  if (flags.keep !== undefined) updates.keepRecentTokens = tokens("keep", flags.keep, 1000);
  const summaries = flags.summaries;
  if (summaries !== undefined) {
    if (summaries !== "on" && summaries !== "off") throw new CliError("--summaries needs on or off.");
    updates.summaries = summaries === "on";
  }
  const rawCost = flags["max-summary-cost"];
  if (rawCost !== undefined) {
    const cost = Number(rawCost);
    if (rawCost.trim() === "" || !Number.isFinite(cost) || cost < 0 || /^0[xob]/i.test(rawCost.trim())) {
      throw new CliError("--max-summary-cost needs a nonnegative USD amount.");
    }
    updates.maxSummaryCostUsdPerChat = cost;
  }
  const model = flags["summary-model"];
  if (model !== undefined) updates.summaryModel = model;
  const instructions = flags["summary-instructions"];
  const file = flags["summary-instructions-file"];
  if (instructions !== undefined && file !== undefined) {
    throw new CliError("Use either --summary-instructions or --summary-instructions-file.");
  }
  // The wire policy uses an optional string. An empty string adds no instructions.
  if (instructions !== undefined) updates.summaryInstructions = instructions === "none" ? "" : instructions;
  if (file !== undefined) updates.summaryInstructions = await readFile(file, "utf8");
  return updates;
}

async function readAgentContext(agent: string, flags: Flags, api: Request): Promise<AgentContext> {
  const { agents } = await api<{ agents: { slug: string; context?: AgentContext }[] }>(flags, "GET", "/agent-models");
  const match = agents.find(({ slug }) => slug === agent);
  if (!match) throw new CliError(`No agent named ${agent}.`);
  if (!match.context) throw new CliError("This LittleDB server does not report agent context settings.");
  return match.context;
}

const showPoint = (point: string | number) => typeof point === "number" ? `${point} tokens` : point;

function showInstructions(instructions: string | undefined): string {
  if (!instructions) return "none";
  const characters = Array.from(instructions);
  const preview = JSON.stringify(characters.slice(0, 80).join(""));
  return `${preview}${characters.length > 80 ? "…" : ""} (${characters.length} characters)`;
}

function showContext(effective: EffectiveContext, agent: string | undefined, out: Output) {
  const { contextPolicy, contextFrom, maxOutputTokens, maxOutputFrom } = effective;
  const labels: Record<Source, string> = { agent: "agent", project: "project", default: "LittleDB's default" };
  const from = (source: Source) => agent !== undefined && source !== "agent"
    ? `${labels[source]}, used where the agent's code sets none`
    : labels[source];
  out(`Compression  ${contextPolicy === false ? "off" : "on"} (${from(contextFrom)})`);
  if (contextPolicy !== false) {
    const { compressAt = "90%", keepRecentTokens, summaries = true, maxSummaryCostUsdPerChat } = contextPolicy;
    out(`  Compress at     ${showPoint(compressAt)}`);
    out(`  Keep recent     ${keepRecentTokens === undefined ? "up to 20000 tokens, capped at 25% of the window" : `${keepRecentTokens} tokens`}`);
    out(`  Summaries       ${summaries ? "on" : "off"}`);
    out(`  Summary cost    ${maxSummaryCostUsdPerChat === undefined ? "no cap" : `$${maxSummaryCostUsdPerChat} per chat`}`);
    const { preparation, prepareAtFrom, summaryModelFrom, summaryInstructionsFrom } = effective;
    if (preparation) {
      const { prepareAt, summaryModel, summaryInstructions } = contextPolicy;
      let point = "off";
      if (preparation.tokens !== false) {
        const resolved = showPoint(preparation.tokens);
        point = typeof prepareAt === "string" ? `${prepareAt} (${resolved})` : resolved;
      } else if (preparation.reason === "prepare_point_not_below_compress_point") {
        point = "off (preparation point is at or above compression)";
      }
      out(`  Prepare at      ${point} (${from(prepareAtFrom ?? "default")})`);
      out(`  Summary model   ${summaryModel ?? "same"} (${from(summaryModelFrom ?? "default")})`);
      out(`  Summary instructions  ${showInstructions(summaryInstructions)} (${from(summaryInstructionsFrom ?? "default")})`);
    }
  }
  out(`Max output   ${maxOutputTokens === null ? "no limit" : `${maxOutputTokens} tokens`} (${from(maxOutputFrom)})`);
}

export async function runContext(args: string[], flags: Flags, missingValues: ReadonlySet<string>, api: Request, out: Output): Promise<void> {
  const agent = flags.agent;
  if (missingValues.has("agent") || (agent !== undefined && !NAME_PATTERN.test(agent))) {
    throw new CliError("--agent needs a valid agent name.");
  }
  if (args.length === 0) {
    checkFlags(flags, ["agent", "json"]);
    const json = booleanFlag(flags, "json");
    if (agent !== undefined) {
      const context = await readAgentContext(agent, flags, api);
      return json ? out(JSON.stringify(context, null, 2)) : showContext(context.effective, agent, out);
    }
    const { settings, contextSettings } = await api<ModelSettingsView>(flags, "GET", "/settings");
    const { contextPolicy, maxOutputTokens } = settings ?? {};
    const effective: EffectiveContext = contextSettings?.effective ?? {
      contextPolicy: contextPolicy ?? {},
      contextFrom: contextPolicy == null ? "default" : "project",
      maxOutputTokens: maxOutputTokens ?? null,
      maxOutputFrom: maxOutputTokens == null ? "default" : "project",
    };
    return json ? out(JSON.stringify(effective, null, 2)) : showContext(effective, undefined, out);
  }

  if (args.length !== 1 || args[0] !== "set") throw new CliError(`Usage: littledb ${contextUsage} or littledb ${contextSetUsage}`);
  checkFlags(flags, [
    "agent", "compress-at", "prepare-at", "keep", "summaries", "summary-model", "summary-instructions",
    "summary-instructions-file", "max-summary-cost", "max-output", "off", "inherit",
  ]);
  const off = booleanFlag(flags, "off");
  const inherit = booleanFlag(flags, "inherit");
  const updates = await policyUpdates(flags, missingValues);
  const updatePolicy = Object.keys(updates).length > 0;
  const output = flags["max-output"];
  if (output === "none" && agent !== undefined) {
    throw new CliError("An agent cannot set --max-output none. Use --inherit to clear its settings and use the inherited cap.");
  }
  if (inherit && (off || updatePolicy || output !== undefined)) {
    throw new CliError("--inherit clears the policy and output cap. Use it without other setting flags.");
  }
  if (off && updatePolicy) throw new CliError("--off cannot be combined with compression settings.");
  if (!inherit && !off && !updatePolicy && output === undefined) {
    throw new CliError(`Usage: littledb ${contextSetUsage}`);
  }

  const patch: ContextSettings = {};
  if (output !== undefined) patch.maxOutputTokens = output === "none" ? null : tokens("max-output", output);
  if (inherit) {
    patch.contextPolicy = null;
    patch.maxOutputTokens = null;
  } else if (off) {
    patch.contextPolicy = false;
  } else if (updatePolicy) {
    // The server replaces the policy object. Only saved fields at this level should carry over.
    const current = agent === undefined
      ? (await api<ModelSettingsView>(flags, "GET", "/settings")).settings
      : (await readAgentContext(agent, flags, api)).agent;
    const previous = current?.contextPolicy || {};
    patch.contextPolicy = { ...previous, ...updates };
  }

  // Both routes retain maxOutputTokens when the body omits it.
  if (agent === undefined) {
    await api(flags, "PATCH", "/settings", patch, { errorDetails: true });
    out("Updated project context settings.");
  } else {
    await api(flags, "PUT", `/subjects/${encodeURIComponent(`harness:${agent}`)}/context`, patch, { errorDetails: true });
    out(`Updated context settings for ${agent}.`);
  }
}
