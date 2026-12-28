import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, type Flags } from "./auth.js";
import { commandHint } from "./messages.js";

export const agentSettingsUsage = [
  "agents settings <agent> [<setting>] [--project <slug>] [--json]",
  "agents settings <agent> [--budget <usd|start>] [--max-steps <n|none>] [--project <slug>]",
];

type Request = (flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>;
type Write = (line: string) => void;

const setting = z.looseObject({
  key: z.string(), label: z.string(), does: z.string(), text: z.string(), notes: z.array(z.string()),
  higher: z.string().optional(), lower: z.string().optional(), file: z.string().optional(),
  changedBy: z.enum(["littledb", "asks", "person"]),
});
type Setting = z.infer<typeof setting>;

const groups: Record<Setting["changedBy"], string> = {
  littledb: "LittleDB changes these after its tests",
  asks: "LittleDB asks you before it raises these",
  person: "Only you change these",
};

const usage = `Usage: littledb ${agentSettingsUsage.join("\n   or: littledb ")}`;

function dollars(value: string): number {
  const usd = Number(value);
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || usd <= 0) throw new CliError("--budget needs an amount in US dollars above 0, or start.");
  return usd;
}

function steps(value: string): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) throw new CliError("--max-steps needs a whole number of at least 1, or none.");
  return count;
}

async function read(agent: string, flags: Flags, request: Request): Promise<Setting[]> {
  const parsed = z.looseObject({ settings: z.array(setting) }).safeParse(
    await request(flags, "GET", `/subjects/${encodeURIComponent(`harness:${agent}`)}/settings`));
  if (!parsed.success) throw new CliError("LittleDB returned settings that this version of the CLI can't read.");
  return parsed.data.settings;
}

function show(settings: Setting[], out: Write) {
  const width = Math.max(...settings.map(({ label }) => label.length)) + 2;
  for (const [who, title] of Object.entries(groups)) {
    const own = settings.filter(({ changedBy }) => changedBy === who);
    if (!own.length) continue;
    out(title);
    for (const { key, label, text } of own) out(`  ${label.padEnd(width)}${text}  (${key})`);
  }
}

function explain({ key, label, does, text, notes, higher, lower, file, changedBy }: Setting, out: Write) {
  out(`${label}: ${text}  (${file ?? key})`);
  out(does);
  if (higher) out(`Higher: ${higher}`);
  if (lower) out(`Lower: ${lower}`);
  for (const note of notes) out(`Now: ${note}`);
  out(`${groups[changedBy].replace(" these", " it")}.`);
}

/** What an agent runs with, what each setting is for and who changes it. Sets the two limits that LittleDB asks about. */
export async function runAgentSettings(argv: string[], request: Request, out: Write): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      url: { type: "string" }, "littledb-url": { type: "string" }, key: { type: "string" }, project: { type: "string" },
      verbose: { type: "boolean" }, json: { type: "boolean" }, budget: { type: "string" }, "max-steps": { type: "string" },
    } });
  } catch { throw new CliError(usage); }
  const { positionals: [, , agent, name, ...rest], tokens, values } = parsed;
  if (!agent || rest.length) throw new CliError(usage);
  if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const options = tokens.flatMap(token => token.kind === "option" ? [token] : []);
  if (new Set(options.map(option => option.name)).size !== options.length || options.some(option => option.value?.trim() === "")) throw new CliError(usage);
  const { budget, "max-steps": maxSteps, json, verbose: _verbose, ...flags } = values;

  if (budget === undefined && maxSteps === undefined) {
    const settings = await read(agent, flags, request);
    const shown = name === undefined ? settings : settings.filter(({ key }) => key === name || key.startsWith(`${name}.`));
    if (!shown.length) throw new CliError(name === undefined ? `${agent} has no settings.` : `${agent} has no setting ${name}. See ${commandHint(`agents settings ${agent}`)}.`);
    if (json) return out(JSON.stringify(shown, null, 2));
    if (name === undefined) {
      show(shown, out);
      return out(`What one is for: ${commandHint(`agents settings ${agent} <setting>`)}`);
    }
    return shown.forEach((row, i) => { if (i) out(""); explain(row, out); });
  }

  if (name !== undefined || json) throw new CliError(usage);
  // Check both before the first write.
  const usd = budget === undefined ? undefined : budget === "start" ? null : dollars(budget);
  const limit = maxSteps === undefined ? undefined : maxSteps === "none" ? null : steps(maxSteps);
  if (usd !== undefined) {
    const saved = await request(flags, "PUT", `/subjects/${encodeURIComponent(`harness:${agent}`)}/context`, { budgetUsdPerAnswer: usd });
    const now = z.looseObject({ budgetUsdPerAnswer: z.number().nullish() }).safeParse(saved).data?.budgetUsdPerAnswer;
    if (usd !== null && now !== usd) throw new CliError("LittleDB did not confirm the budget. Check the current settings before retrying.");
    out(now == null ? `${agent} has no budget yet. LittleDB sets one from what its answers cost.` : `An answer of ${agent} may cost $${now} on average.`);
  }
  if (limit !== undefined) {
    const saved = await request(flags, "PATCH", `/agents/${encodeURIComponent(agent)}/settings`, { limits: { maxSteps: limit } });
    const now = z.looseObject({ settings: z.looseObject({ limits: z.looseObject({ maxSteps: z.number().optional() }) }) }).safeParse(saved);
    if (!now.success || now.data.settings.limits.maxSteps !== (limit ?? undefined)) throw new CliError("LittleDB did not confirm the step limit. Check the current settings before retrying.");
    out(limit === null ? `An answer of ${agent} has no step limit.` : `An answer of ${agent} may take ${limit} ${limit === 1 ? "step" : "steps"}.`);
  }
}
