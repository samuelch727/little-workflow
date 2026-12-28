import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import { CliError } from "./auth.js";
import {
  adjustFlags, loosenReasons, upkeepEdit, upkeepRule,
  type EffectiveUpkeep, type PolicyDefaults, type Source, type StoredPolicy, type UpkeepBlock, type UpkeepPath, type UpkeepSources,
} from "./model-upkeep-policy.js";

const showUsage = "models upkeep [--agent <ref>] [--json]";
const setUsage = "models upkeep set [--agent <ref>] [--preset never-worse|trade|better|current|ask|off] [--floor <pct>] [--paths cheaper,better,successor|none] [--discover list|providers] [--schedule on-change|daily|weekly|manual] [--quality <0-1|live>] [--cost <ratio>] [--latency <ratio>] [--prefer cheapest|best|newest] [--switch auto|ask] [--test-budget <usd|none>] [--reset <field>] [--inherit] [--yes] [--json]";
const runUsage = "models upkeep run --agent <ref> [--json]";
const eventsUsage = "models events [--since <date>] [--json]";
const helpText = {
  [showUsage]: "Show effective rules, their sources, this month's test spend, and recent runs.",
  [setUsage]: "Apply a preset or adjust individual fields. Trade needs a percentage floor. Reset accepts comma-separated field names. Use --agent with --inherit to follow the project.",
  [runUsage]: "Start an upkeep pass now and show each candidate's outcome.",
  [eventsUsage]: "List catalog events for this project. Use an ISO date or timestamp with --since.",
};

export const modelUpkeepUsage = [showUsage, setUsage, runUsage, eventsUsage];

export function modelUpkeepHelp(args: string[]): string {
  const usage = args[0] === "events" ? eventsUsage : args[1] === "set" ? setUsage : args[1] === "run" ? runUsage : showUsage;
  return `Usage: littledb ${usage}\n${helpText[usage]}`;
}

type Flags = Record<string, string>;
type Request = <T>(flags: Flags, method: string, path: string, body?: unknown) => Promise<T>;
type Output = (line: string) => void;
type JsonOutput = (value: unknown) => void;
type Spend = { monthUsd: number; budgetUsd: number | null };

type TokenCounts = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
type UpkeepRun = {
  id: string;
  at: string;
  trigger: "event" | "schedule" | "manual" | "live_changed" | "list_changed";
  liveModel: string;
  status: "filed" | "nothing" | "skipped";
  runs: number;
  forced: boolean;
  eventIds?: string[];
  tokens?: TokenCounts;
  why?: string;
  testCostUsd?: number;
  candidates: {
    model: string;
    path?: UpkeepPath;
    forced: boolean;
    estimatedCostPerRun?: number;
    ratio?: number;
    why: string;
    proposalId?: string;
    experimentId?: string;
    testCostUsd?: number;
    outcome: "testing" | "switched" | "failed" | "rejected" | "waiting" | "skipped";
  }[];
};

type AgentUpkeep = {
  slug: string;
  name: string;
  own?: UpkeepBlock;
  from: Source;
  fromFields: UpkeepSources;
  effective: EffectiveUpkeep;
  gates: { margin: number };
  liveModel: string | null;
  runs: UpkeepRun[];
  spend: Spend;
  dataset?: { cases: number; score: number | null };
};

type Overview = { project?: UpkeepBlock; spend: Spend; agents: AgentUpkeep[] };
type SettingsView = { settings: { policy?: StoredPolicy | null }; defaults: { policy: PolicyDefaults } };
type SubjectDetail = { subject: { kind: "harness" | "workflow" }; policyOverride: StoredPolicy | null };

type CatalogEvent = {
  publicId: string;
  at: string;
  kind: "added" | "cheaper" | "deprecated" | "removed";
  modelId: string;
  price?: TokenCounts;
  previousPrice?: TokenCounts;
  assessment?: { summary: string; replaces: string | null; fits: UpkeepPath[] };
};

function validateFlags(flags: Flags, missingValues: ReadonlySet<string>, allowed: string[]) {
  for (const [flag, value] of Object.entries(flags)) {
    if (!["url", "key", "project", "littledb-url", "json", ...allowed].includes(flag)) {
      throw new CliError(`Unknown flag --${flag}. See littledb help.`);
    }
    if (missingValues.has(flag) || value === "") throw new CliError(`--${flag} needs a value.`);
    if (["json", "yes", "inherit"].includes(flag) && value !== "true") {
      throw new CliError(`--${flag} takes no value.`);
    }
  }
}

function subjectPath(agent: string): string {
  // The API accepts a public subject ID or a kind-qualified ref. A bare slug names a harness.
  const id = /^sub_[0-9a-hjkmnp-tv-z]{26}$/i.test(agent);
  const qualified = agent.startsWith("harness:");
  const slug = qualified ? agent.slice("harness:".length) : agent;
  if (!slug || slug.length > 200 || /[\p{Cc}\p{Cf}]/u.test(slug) || slug !== slug.trim() || (!qualified && slug.includes(":"))) {
    throw new CliError("--agent needs an agent slug, harness:slug, or subject ID.");
  }
  return `/subjects/${encodeURIComponent(id ? agent : `harness:${slug}`)}`;
}

function sinceQuery(since: string | undefined): string {
  if (since === undefined) return "";
  const datePart = since.slice(0, 10);
  const day = Date.parse(datePart);
  const instant = Date.parse(since);
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(since) ||
    !Number.isFinite(day) || !Number.isFinite(instant) || new Date(day).toISOString().slice(0, 10) !== datePart) {
    throw new CliError("--since needs an ISO date (YYYY-MM-DD) or timestamp with a time zone.");
  }
  return `?${new URLSearchParams({ since: new Date(instant).toISOString() })}`;
}

const usd = (amount: number) => `$${amount > 0 && amount < 0.01 ? amount : amount.toFixed(2)}`;
const budget = (amount: number | null) => amount === null ? "no upkeep cap" : usd(amount);

function showRule({ effective: rule, fromFields: from, gates }: Pick<AgentUpkeep, "effective" | "fromFields" | "gates">, out: Output) {
  const quality = rule.accept.quality?.atLeast;
  out(`  Paths: ${rule.paths.join(", ") || "none"} (${from.paths})`);
  out(`  Discover: ${rule.discover} (${from.discover})`);
  out(`  Schedule: ${rule.schedule} (${from.schedule})`);
  out(`  Quality: ${quality ?? `gate margin ${gates.margin}`} (${from.accept.quality})`);
  out(`  Cost ceiling: ${rule.accept.cost.atMost}x (${from.accept.cost})`);
  out(`  Latency ceiling: ${rule.accept.latency ? `${rule.accept.latency.atMost}x` : "none"} (${from.accept.latency})`);
  out(`  Prefer: ${rule.prefer} (${from.prefer})`);
  out(`  Switch: ${rule.switch} (${from.switch})`);
  out(`  Monthly test budget: ${budget(rule.testBudgetUsdPerMonth)} (${from.testBudgetUsdPerMonth})`);
}

function showSpend(spend: Spend, out: Output) {
  out(`  This month's test spend (project, UTC): ${usd(spend.monthUsd)} / ${budget(spend.budgetUsd)}`);
}

function showRun(run: UpkeepRun, out: Output) {
  const cost = run.testCostUsd === undefined ? "" : `, test spend ${usd(run.testCostUsd)}`;
  out(`  ${run.at} ${run.id} · ${run.trigger} · ${run.status} · compared with ${run.liveModel}${cost}`);
  if (run.why) out(`    ${run.why}`);
  for (const candidate of run.candidates) {
    const path = candidate.path === undefined ? "no path" : candidate.path;
    out(`    ${candidate.model} (${path}${candidate.forced ? ", forced" : ""}) · ${candidate.outcome} · ${candidate.why}`);
  }
}

function showAgent(agent: AgentUpkeep, out: Output) {
  out(`${agent.name} (${agent.slug}) · live model: ${agent.liveModel ?? "none"} · rule from ${agent.from}`);
  showRule(agent, out);
  showSpend(agent.spend, out);
  if (!agent.runs.length) out("  No recent upkeep runs.");
  for (const run of agent.runs) showRun(run, out);
}

async function projectPolicy(flags: Flags, api: Request) {
  const { settings, defaults } = await api<SettingsView>(flags, "GET", "/settings");
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
    (settings.policy != null && (typeof settings.policy !== "object" || Array.isArray(settings.policy)))) {
    throw new CliError("LittleDB did not return the stored project settings.");
  }
  if (!defaults?.policy?.goal || !defaults.policy.gates) throw new CliError("LittleDB did not return the project policy defaults.");
  return { project: settings.policy ?? {}, defaults: defaults.policy };
}

async function policySnapshot(flags: Flags, api: Request, subject: string | undefined) {
  const project = projectPolicy(flags, api);
  if (subject === undefined) return project;
  const [{ policyOverride, subject: detail }, policy] = await Promise.all([
    api<SubjectDetail>(flags, "GET", subject),
    project,
  ]);
  if (detail?.kind !== "harness") throw new CliError("Only agents have model upkeep.");
  if (policyOverride !== null && (!policyOverride || typeof policyOverride !== "object" || Array.isArray(policyOverride))) {
    throw new CliError("LittleDB did not return the stored agent policy.");
  }
  return { ...policy, agent: policyOverride ?? {} };
}

async function show(flags: Flags, api: Request, subject: string | undefined, out: Output, json: JsonOutput) {
  if (subject !== undefined) {
    const agent = await api<AgentUpkeep>(flags, "GET", `${subject}/model-upkeep`);
    return flags.json ? json(agent) : showAgent(agent, out);
  }
  const view = await api<Overview>(flags, "GET", "/model-upkeep");
  if (flags.json) return json(view);
  // The overview exposes the stored block. Project goal and gate defaults come from /settings.
  const { defaults, project } = await projectPolicy(flags, api);
  out("Project model upkeep");
  showRule(upkeepRule(defaults, project), out);
  showSpend(view.spend, out);
  if (!view.agents.length) out("No agents are listed for upkeep.");
  for (const agent of view.agents) showAgent(agent, out);
}

async function confirmLoosening(reasons: string[], yes: boolean): Promise<void> {
  process.stderr.write(`This change loosens the model upkeep rule. It would allow ${reasons.join(", ")}.\n`);
  if (yes) return;
  if (!process.stdin.isTTY) throw new CliError("Pass --yes to confirm this change in a non-interactive session.");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question("Save this change? [y/N] ").catch(() => "");
    if (!/^y(?:es)?$/i.test(answer.trim())) throw new CliError("Model upkeep change cancelled.");
  } finally {
    prompt.close();
  }
}

async function save(flags: Flags, api: Request, subject: string | undefined, out: Output, json: JsonOutput) {
  const inherit = flags.inherit === "true";
  if (inherit && subject === undefined) throw new CliError("--inherit needs --agent.");
  const edit = upkeepEdit(flags, inherit);
  const before = await policySnapshot(flags, api, subject);
  const stored = "agent" in before ? before.agent : before.project;
  const next = { ...stored };
  const block = edit(stored.modelUpkeep);
  if (block === undefined) delete next.modelUpkeep;
  else next.modelUpkeep = block;
  if (!isDeepStrictEqual(stored, next)) {
    const after = "agent" in before
      ? upkeepRule(before.defaults, before.project, next)
      : upkeepRule(before.defaults, next);
    const reasons = loosenReasons(upkeepRule(before.defaults, before.project, "agent" in before ? before.agent : undefined), after);
    const yes = flags.yes === "true";
    if (reasons.length) {
      await confirmLoosening(reasons, yes);
      if (!yes && !isDeepStrictEqual(before, await policySnapshot(flags, api, subject))) {
        throw new CliError("The stored policy changed while you were confirming. Review the current rule and try again.");
      }
    }

    // The REST routes replace policy wholesale and enforce permission and any owner-only change.
    const policy = subject !== undefined && !Object.keys(next).length ? null : next;
    await api(flags, "PATCH", subject ?? "/settings", { policy });
  }
  return show(flags, api, subject, out, json);
}

export async function runModelUpkeep(args: string[], flags: Flags, missingValues: ReadonlySet<string>, api: Request, out: Output, json: JsonOutput): Promise<void> {
  const [command, action] = args;
  if (command === "events" && args.length === 1) {
    validateFlags(flags, missingValues, ["since"]);
    const events = await api<{ events: CatalogEvent[] }>(flags, "GET", `/model-catalog/events${sinceQuery(flags.since)}`);
    if (flags.json) return json(events);
    if (!events.events.length) return out("No model catalog events.");
    for (const event of events.events) {
      const price = event.price ? ` · ${usd(event.price.input)}/${usd(event.price.output)} per M tokens in/out` : "";
      const previous = event.previousPrice ? ` (was ${usd(event.previousPrice.input)}/${usd(event.previousPrice.output)})` : "";
      out(`${event.at} · ${event.kind} · ${event.modelId}${price}${previous}`);
      if (!event.assessment) continue;
      const { summary, replaces, fits } = event.assessment;
      out(`  ${summary.replaceAll("\n", "\n  ")}`);
      if (replaces) {
        const label = event.kind === "deprecated" || event.kind === "removed" ? "Replacement" : "Replaces";
        out(`  ${label}: ${replaces}`);
      }
      out(`  Fits: ${fits.join(", ") || "none"}`);
    }
    return;
  }
  if (command !== "upkeep" || args.length > 2 || (action !== undefined && action !== "set" && action !== "run")) {
    throw new CliError(modelUpkeepHelp(args));
  }
  validateFlags(flags, missingValues, action === "set"
    ? ["agent", "preset", "floor", "reset", "inherit", "yes", ...adjustFlags]
    : ["agent"]);
  const subject = flags.agent === undefined ? undefined : subjectPath(flags.agent);
  if (action === "set") return save(flags, api, subject, out, json);
  if (action === "run") {
    if (subject === undefined) throw new CliError(`Usage: littledb ${runUsage}`);
    // A conflict (no live version or a changed live version) is surfaced by the transport without a retry.
    const run = await api<UpkeepRun>(flags, "POST", `${subject}/model-upkeep/run`);
    return flags.json ? json(run) : showRun(run, out);
  }
  return show(flags, api, subject, out, json);
}
