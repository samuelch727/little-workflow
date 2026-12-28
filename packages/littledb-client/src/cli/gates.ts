import { isDeepStrictEqual, parseArgs } from "node:util";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, safeMessage } from "./auth.js";
import { commandHint } from "./messages.js";
import { editOutcomes, outcomeGate, points, policyEdit, readPolicy, storedPolicy, type Request } from "./policy.js";
import { ApiError } from "./service-api.js";

export const gatesUsage = [
  "gates [--agent <agent>] [--project <slug>] [--json]",
  "gates show <gate> [--agent <agent>] [--project <slug>] [--json]",
  "gates set <gate> <limit|none|on|off|stop|show> [--agent <agent>] [--project <slug>] [--dry-run]",
  "gates set <gate> --use-shared [--agent <agent>] [--project <slug>] [--dry-run]",
  "gates add eval <name> | outcome <name>[=<margin>] | guardrail [--project <slug>]",
];

type Mode = "stops" | "shown" | "off";
type Gate = {
  key: string; group: string; name: string; does: string;
  kind: "drop" | "min" | "max" | "pair";
  set_by: "people" | "littledb"; mode: Mode;
  shown_because?: "untrusted" | "out_of_service";
  limit?: number | undefined; unit?: "point" | "percent" | "x" | "own" | "bytes" | "count";
  setting?: string; source: { type: "policy" | "eval" | "guardrail" | "outcome" | "littledb"; id?: string };
  agent: string | null; own: { agent: string; limit?: number; mode?: Mode }[];
};
type Verdict = "pass" | "fail" | "insufficient";
type Measure = { kind: "drop"; live: number; new: number; low: number; high: number } | { kind: "max" | "min"; value: number };
type Change = {
  title: string; agent: string; version: number | null; state: string; at: string | null; by_hand: boolean;
  results: { key: string; verdict: Verdict; detail: string; measure?: Measure }[];
};
type Page = { gates: Gate[]; changes: Change[]; agents: { ref: string; name: string }[]; nextCursor: string | null };
type Write = (line: string) => void;

const modes = { shown: "Only shown", stops: "Required", off: "Off" };
const verdicts = { pass: "Passed", fail: "Didn't pass", insufficient: "Not enough data yet" };

function scaled(value: number) {
  return Number((value * 100).toPrecision(12));
}

function measured(unit: Gate["unit"], measure: Measure) {
  if (measure.kind === "drop") {
    const score = unit === "point";
    const live = score ? scaled(measure.live) : measure.live;
    const next = score ? scaled(measure.new) : measure.new;
    const amount = score ? points(Math.abs(measure.low)) : Math.abs(measure.low);
    const range = measure.low < 0 ? `could be ${amount} ${score ? "worse" : "lower"}`
      : measure.low > 0 ? `at least ${amount} ${score ? "better" : "higher"}` : "no drop";
    return `Live ${live}, new ${next}, ${range}`;
  }
  const { value } = measure;
  if (unit === "x") return `${value}×`;
  if (unit === "percent") return `${scaled(value)}%`;
  if (unit === "bytes") return `${value} bytes`;
  return String(unit === "point" ? scaled(value) : value);
}

/** What decides where a project leaves a measure without a limit of its own. */
const WITHOUT_LIMIT: Record<string, string> = { "gates.maxLatencyRatio": "No limit", "gates.maxCostRatio": "The agent's budget" };
const withoutLimit = (gate: Gate) => WITHOUT_LIMIT[gate.setting ?? ""];
const mayHaveNoLimit = (gate: Gate) => withoutLimit(gate) !== undefined;

function rule(gate: Gate, limit = gate.limit) {
  const without = withoutLimit(gate);
  if (limit === undefined && gate.mode === "shown" && without) return without;
  if (gate.key === "budget") return "Each agent's own";
  if (gate.kind === "pair" || limit === undefined) return modes[gate.mode];
  const amount = gate.unit === "point" ? points(limit)
    : gate.unit === "percent" ? `${scaled(limit)}% of runs`
    : gate.unit === "x" ? `${limit}× the live version`
    : gate.unit === "bytes" ? `${limit} bytes` : String(limit);
  if (gate.kind === "drop") return `At most ${amount} ${gate.unit === "own" ? "lower" : "worse"}`;
  return `${gate.kind === "min" ? "At least" : "At most"} ${amount}`;
}

function describe(gate: Gate, changes: Change[], compact: boolean) {
  const words = [rule(gate)];
  if (gate.mode !== "stops" && gate.limit !== undefined) words.push(modes[gate.mode]);
  if (gate.shown_because === "untrusted") words.push("Labels not confirmed");
  if (gate.shown_because === "out_of_service") words.push("Out of service");
  if (gate.set_by === "littledb") words.push("Set by LittleDB");
  else if (!compact) words.push("People can change it");
  const held = changes.filter(c => c.at === gate.key && !c.by_hand).length;
  if (held || !compact) words.push(`${held} stopped or held`);
  return words;
}

function recent(page: Page, gate: Gate) {
  return page.changes.filter(c => !gate.agent || gate.agent === c.agent);
}

function list(page: Page, write: Write) {
  if (!page.gates.length) return write("No gates yet.");
  // The service orders groups and rows, including unfamiliar gates.
  let group;
  for (const gate of page.gates) {
    if (group !== gate.group) {
      group = gate.group;
      write(group.charAt(0).toUpperCase() + group.slice(1));
    }
    const name = gate.agent ? `${gate.name} (${gate.agent})` : gate.name;
    let line = `  ${name}`;
    for (const part of describe(gate, recent(page, gate), true)) {
      if (line.length + 3 + part.length > (process.stdout.columns || 80)) {
        write(line);
        line = `    ${part}`;
      } else line += ` · ${part}`;
    }
    write(line);
  }
}

function title(change: Change) {
  return `${change.title} (${change.agent}${change.version == null ? "" : " v" + change.version})`;
}

function show(page: Page, gate: Gate, write: Write) {
  write(gate.name);
  write(gate.does);
  const changes = recent(page, gate);
  write(describe(gate, changes, false).join(" · "));
  for (const own of gate.own) {
    const agent = page.agents.find(a => a.ref === own.agent);
    const settings = mayHaveNoLimit(gate) ? [rule({ ...gate, ...own, limit: own.limit })]
      : [own.limit === undefined ? "" : rule(gate, own.limit), own.mode && modes[own.mode]];
    write(`  ${agent?.name ?? own.agent} (${own.agent}) · ${settings.filter(Boolean).join(" · ")}`);
  }
  if (!changes.length) write("No recent changes.");
  let missing = 0;
  for (const change of changes) {
    const result = change.results.find(r => r.key === gate.key);
    if (!result) {
      missing++;
      continue;
    }
    const detail = result.measure ? measured(gate.unit, result.measure) : result.detail;
    write(`  ${title(change)} · ${verdicts[result.verdict]}${detail ? " · " + detail : ""}`);
  }
  if (missing) write(`${missing} other ${missing === 1 ? "change" : "changes"} had no result here.`);
}

function select(gates: Gate[], name: string) {
  let matches = gates.filter(g => g.key === name);
  if (!matches.length) matches = gates.filter(g => g.name === name);
  if (!matches.length) throw new CliError("No matching gate. Run " + commandHint("gates") + " to see the names.");
  if (matches.length > 1) {
    const choices = matches.map(g => g.agent ? `${g.key} (${g.agent})` : g.key);
    throw new CliError(safeMessage(`More than one gate matches. Choose a key or use --agent. ${choices.join(", ")}`));
  }
  return matches[0]!;
}

function verdict(measure: Measure, limit: number, complete: boolean): Verdict {
  if (measure.kind === "drop") {
    // As in core verdictAt, a range touching the threshold is inconclusive until complete.
    if (measure.low > -limit) return "pass";
    return measure.high < -limit || complete ? "fail" : "insufficient";
  }
  return (measure.kind === "min" ? measure.value >= limit : measure.value <= limit) ? "pass" : "fail";
}

function preview(page: Page, gate: Gate, agent: string | undefined, mode: Mode, limit: number | undefined, write: Write) {
  let changed = 0, unknown = 0;
  for (const c of recent(page, gate)) {
    if (c.by_hand) continue;
    const own = agent ? undefined : gate.own.find(o => o.agent === c.agent);
    const result = c.results.find(r => r.key === gate.key);
    const keeps = mayHaveNoLimit(gate) ? own : limit === undefined ? own?.mode : own?.limit !== undefined;
    if (!result || keeps) continue;
    let next: Verdict = "pass";
    if ((own?.mode ?? mode) === "stops") {
      if (limit === undefined) next = result.verdict;
      else if (result.measure && result.measure.kind === gate.kind) {
        next = verdict(result.measure, limit, c.state !== "testing" && result.verdict !== "insufficient");
      } else {
        unknown++;
        continue;
      }
    }
    const before = c.at === gate.key || (own?.mode ?? gate.mode) === "stops" ? result.verdict : "pass";
    if (next === before) continue;
    const other = c.results.find(r => r.key !== gate.key && r.verdict !== "pass" &&
      page.gates.some(g => g.key === r.key && (!g.agent || g.agent === c.agent) &&
        (g.own.find(o => o.agent === c.agent)?.mode ?? g.mode) === "stops"));
    const effect = next === "fail" ? "would have stopped here" : next === "insufficient" ? "would have waited for more data"
      : other || (c.at && c.at !== gate.key) ? "would have passed this gate. Another one still holds it"
      : "would have passed this gate and could have waited for a person";
    write(`${title(c)} ${effect}.`);
    changed++;
  }
  if (!changed) write("No known change to recent results.");
  if (unknown) write(`Cannot compare ${unknown} ${unknown === 1 ? "result" : "results"} without matching measurements.`);
}

function parseLimit(gate: Gate, raw: string) {
  const percent = gate.unit === "percent";
  if (percent && !raw.endsWith("%")) throw new CliError("Supply a percentage such as 10%.");
  const number = percent ? raw.slice(0, -1) : raw;
  const value = Number(number);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(number) || !Number.isFinite(value)) {
    throw new CliError(mayHaveNoLimit(gate) ? "Supply a limit such as 1.5, or none." : "Supply a finite, non-negative limit.");
  }
  if (gate.unit === "point" && value > 50) throw new CliError("Choose a limit from 0 to 50 points.");
  if (percent && value > 100) throw new CliError("Choose a limit from 0% to 100%.");
  const minimum = gate.setting === "trial.minRuns" ? 5 : 1;
  if (gate.unit === "count" && (!Number.isSafeInteger(value) || value < minimum)) {
    throw new CliError(`Choose a whole number of at least ${minimum}.`);
  }
  return percent || gate.unit === "point" ? value / 100 : value;
}

type Policy = Record<string, unknown>;

function setScore(policy: Policy, projectPolicy: unknown, gate: Gate, limit: number | undefined) {
  // The suffix is the score name, which may contain colons and differ from the eval title and ID.
  const score = /^quality:(.+)$/s.exec(gate.key)?.[1];
  if (!score) throw new CliError("LittleDB did not return the score for this gate.");
  const gates = { ...storedPolicy(policy.gates) };
  const inherited = storedPolicy(storedPolicy(projectPolicy).gates).limits;
  const previous = gates.limits === undefined ? inherited ?? [] : gates.limits;
  if (!Array.isArray(previous) || !previous.every(item => item && typeof item.score === "string" &&
      Number.isFinite(item.margin))) throw new CliError("LittleDB returned invalid score limits.");
  const limits = previous.slice();
  const index = limits.findIndex(item => item.score === score);
  if (limit === undefined) {
    if (index === -1) return;
    limits.splice(index, 1);
  } else if (index === -1) limits.push({ score, margin: limit });
  else limits[index] = { ...limits[index], margin: limit };
  // An empty agent list can mask a project limit. Omitting it would restore that limit.
  if (limits.length || (Array.isArray(inherited) && inherited.length)) gates.limits = limits;
  else delete gates.limits;
  if (Object.keys(gates).length) policy.gates = gates;
  else delete policy.gates;
}

function setPolicyGate(policy: Policy, projectPolicy: unknown, effective: Policy, gate: Gate, value: string | undefined) {
  const setting = gate.setting;
  if (setting === "gates.margin" || setting === "gates.limits") {
    const limit = value === undefined ? undefined : parseLimit(gate, value);
    setScore(policy, projectPolicy, gate, limit);
    const shared = storedPolicy(effective.gates).margin;
    if (limit === undefined && typeof shared !== "number") throw new CliError("Missing shared margin.");
    return { mode: gate.mode, limit: limit ?? Number(shared) };
  }
  if (value === undefined) throw new CliError("Use --use-shared only for a score.");
  if (setting === "gates.outcomes" && gate.source.type === "outcome" && gate.source.id) {
    const limit = parseLimit(gate, value);
    editOutcomes(policy, projectPolicy, [{ name: gate.source.id, margin: limit }]);
    return { mode: "stops" as const, limit };
  }
  // Only supported settings may select a write path, even if a newer server sends more.
  switch (setting) {
    case "gates.requireReview": case "gates.requireImprovement": case "feedback.gate": {
      if (value !== "on" && value !== "off") throw new CliError("Choose on or off.");
      const on = value === "on";
      if (setting === "feedback.gate") {
        const current = storedPolicy(effective.feedback).gate;
        policy.feedback = { ...storedPolicy(policy.feedback), gate: on ? current === "require" ? "require" : "harm" : "off" };
      } else {
        policy.gates = { ...storedPolicy(policy.gates), [setting.split(".")[1]!]: on };
      }
      return { mode: on ? "stops" as const : "off" as const, limit: undefined };
    }
    case "gates.maxLatencyRatio": case "gates.maxCostRatio": {
      const limit = value === "none" ? undefined : parseLimit(gate, value);
      policy.gates = { ...storedPolicy(policy.gates), [setting.slice("gates.".length)]: limit ?? null };
      return { mode: limit === undefined ? "shown" as const : "stops" as const, limit };
    }
    case "evaluation.minItems": case "trial.minRuns": case "gates.maxErrorRate": {
      const [section, field] = setting.split(".") as [string, string];
      const limit = parseLimit(gate, value);
      policy[section] = { ...storedPolicy(policy[section]), [field]: limit };
      return { mode: gate.mode, limit };
    }
    default: throw new CliError("This gate has no supported policy setting.");
  }
}

export async function runGates(argv: string[], request: Request, write: Write) {
  const usage = () => `Usage: ${gatesUsage.map(line => commandHint(line)).join("\n")}`;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      agent: { type: "string" }, project: { type: "string" }, json: { type: "boolean" },
      "use-shared": { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    throw new CliError(usage());
  }
  const { positionals, values, tokens } = parsed;
  if (values.help) return write(usage());
  const options = tokens.flatMap(t => t.kind === "option" ? [t.name] : []);
  const [action, name, input] = positionals;
  const { project, agent, json, "use-shared": shared, "dry-run": dry } = values;
  const adding = action === "add";
  if (new Set(options).size !== options.length || positionals.some(arg => !arg.trim()) ||
      (action && !["show", "set", "add"].includes(action)) ||
      (json && (adding || action === "set")) || (action !== "set" && (shared || dry)) ||
      (action === "set" && positionals.length !== (shared ? 2 : 3)) ||
      (action === "show" && positionals.length !== 2) ||
      (adding && (!["eval", "outcome", "guardrail"].includes(name!) || positionals.length !== (name === "guardrail" ? 2 : 3)))) {
    throw new CliError(usage());
  }
  const flags = project === undefined ? {} : { project };
  const ref = agent === undefined ? undefined : NAME_PATTERN.test(agent) ? `harness:${agent}` : agent;
  if (ref !== undefined && !/^(harness|workflow):[a-z0-9][a-z0-9._-]{0,62}$/.test(ref)) throw new CliError("Invalid agent name.");
  if (project !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) throw new CliError("Invalid project slug.");
  const selector = project ? ` --project ${project}` : "";
  if (adding && name === "guardrail") {
    return write(commandHint(`guardrails draft <text|@file|->${ref ? " --subject " + ref : ""}${selector}`));
  }
  async function readGatePolicy() {
    const view = await readPolicy(request, flags, ref);
    if (view.agentView && view.agentView.projectPolicy === undefined) {
      throw new CliError("LittleDB did not return the agent policy's project source.");
    }
    return view;
  }
  if (adding && name === "outcome") {
    const outcome = outcomeGate(input!);
    const view = await readGatePolicy();
    const { policy, save } = policyEdit(view);
    editOutcomes(policy, view.agentView?.projectPolicy, [outcome]);
    await save();
    return write("Outcome gate saved. Outcomes need a live trial.");
  }

  let page: Page;
  try {
    page = await request<Page>(flags, "GET", ref ? `/gates?agent=${encodeURIComponent(ref)}` : "/gates");
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && !/harness or workflow not found/i.test(error.message)) {
      throw new CliError("This LittleDB server does not support gates yet.");
    }
    throw error;
  }
  if (!Array.isArray(page?.gates) || !Array.isArray(page.changes) || !Array.isArray(page.agents)) {
    throw new CliError("LittleDB did not return the gates list.");
  }
  if (!action && json) return write(JSON.stringify(page, null, 2));
  if (ref) {
    page = { ...page, gates: page.gates.filter(g => !g.agent || g.agent === ref).map(g => {
      const own = g.own.find(o => o.agent === ref);
      if (!own) return g;
      return { ...g, ...own, agent: g.agent, ...(mayHaveNoLimit(g) ? { limit: own.limit } : {}) };
    }) };
  }
  if (!action) return list(page, write);
  const gate = adding ? select(page.gates.filter(g => g.source.type === "eval"), input!) : select(page.gates, name!);
  if (action === "show") {
    return json ? write(JSON.stringify({ gate, changes: recent(page, gate) }, null, 2)) : show(page, gate, write);
  }
  if (gate.set_by !== "people") throw new CliError("LittleDB sets this one. Nobody can change it.");
  const value = adding ? "stop" : input;
  if (gate.source.type === "guardrail" || (gate.source.type === "eval" && (value === "stop" || value === "show"))) {
    if (value !== "stop" && value !== "show") throw new CliError("Choose stop or show.");
    if (ref) throw new CliError("This switch changes the rule itself. Omit --agent.");
    const id = gate.source.id;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new CliError("Missing or invalid rule ID.");
    const stop = value === "stop";
    write(`${gate.name} · ${stop ? "Stop" : "Only show"}`);
    preview(page, gate, ref, stop && !gate.shown_because ? "stops" : "shown", undefined, write);
    if (gate.source.type === "guardrail") {
      return write(commandHint(`guardrails request-edit ${id} '{"status":"${stop ? "active" : "watch"}"}'${selector}`));
    }
    if (dry) return;
    const reply = await request<{ ok: boolean }>(flags, "PATCH", `/evaluators/${id}`, { role: stop ? "gate" : "watch" });
    if (!reply.ok) throw new CliError("LittleDB did not confirm the role change.");
    return write("Eval role saved. Trust and availability checks still apply.");
  }
  const view = await readGatePolicy();
  const { policy, save } = policyEdit(view);
  const { mode, limit } = setPolicyGate(policy, view.agentView?.projectPolicy, storedPolicy(view.effective), gate, value);
  write(`${gate.name} · ${ref ?? "Project"} · ${limit === undefined ? rule({ ...gate, mode, limit }) : rule(gate, limit)}`);
  preview(page, gate, ref, mode, limit, write);
  if (dry) return;
  const stored = view.agentView ? view.agentView.policyOverride : view.projectView?.settings.policy;
  if (isDeepStrictEqual(stored ?? {}, policy)) return write("Already set. Nothing saved.");
  await save();
  write("Saved. The next change uses it. Past results stay.");
}
