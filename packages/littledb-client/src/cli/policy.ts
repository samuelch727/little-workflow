import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError } from "./auth.js";
import { commandHint } from "./messages.js";
import { printable } from "./trace-compare.js";

export const policyUsage = [
  "policy show [--agent <agent>] [--project <slug>] [--json]",
  "policy keep [--project <slug>]",
  "policy set [--agent <agent>] [--project <slug>] [--goal <text> | --clear-goal]",
  "           [--review-after-runs <n>] [--review-after-failed-runs <n>] [--review-cooldown-hours <h>]",
  "           [--deciding-score <name> | --clear-deciding-score] [--instructions <text|@file|-> | --clear-instructions]",
  "           [--outcome-gate <name>[=<margin>]]... [--clear-outcome-gate <name>]...",
  "           [--goal-outcome <name> | --clear-goal-outcome] [--trial on|off] [--trial-min-runs <n>]",
];

type Policy = Record<string, unknown>;
export type Request = <T>(flags: Record<string, string>, method: string, path: string, body?: unknown) => Promise<T>;
type ProjectPolicy = { settings: { policy?: unknown }; effectivePolicy: unknown; policyVersion: string };
type AgentPolicy = { subject: { id: string }; policy: unknown; policyOverride: unknown; projectPolicy: unknown; policyVersion: string };
type Source = "default" | "project" | "agent";
const reviewFields = [
  ["review-after-runs", "afterRuns"],
  ["review-after-failed-runs", "afterFailedRuns"],
  ["review-cooldown-hours", "cooldownHours"],
] as const;
const fields = ["goal", "deciding-score", "goal-outcome", "instructions"] as const;
const policyObject = (value: unknown): value is Policy => value !== null && typeof value === "object" && !Array.isArray(value);

export function storedPolicy(value: unknown): Policy {
  if (value == null) return {};
  if (policyObject(value)) return value;
  throw new CliError("LittleDB returned an invalid stored policy.");
}

function sourcesFor(effective: Policy, project: Policy, override: Policy) {
  const result: Record<string, Source[]> = Object.create(null);
  function visit(value: unknown, path: string, projectValue: unknown, agentValue: unknown) {
    if (policyObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, path ? `${path}.${key}` : key,
          policyObject(projectValue) ? projectValue[key] : undefined,
          policyObject(agentValue) ? agentValue[key] : undefined);
      }
      return;
    }
    if (path === "instructions") {
      const sources: Source[] = [];
      if (typeof projectValue === "string" && projectValue.trim()) sources.push("project");
      if (typeof agentValue === "string" && agentValue.trim()) sources.push("agent");
      result[path] = sources.length ? sources : ["default"];
    } else {
      result[path] = [isDeepStrictEqual(value, agentValue) ? "agent" : isDeepStrictEqual(value, projectValue) ? "project" : "default"];
    }
  }
  visit(effective, "", project, override);
  return result;
}

async function instructions(input: string): Promise<string> {
  if (input === "-") {
    if (process.stdin.isTTY) throw new CliError("Pipe standing instructions into the command or use --instructions @file.");
    return text(process.stdin);
  }
  if (!input.startsWith("@")) return input;
  try {
    return await readFile(input.slice(1), "utf8");
  } catch {
    throw new CliError("Could not read the standing instructions file.");
  }
}

function outcomeName(name: string, flag: string): string {
  if (!name || name.length > 200 || name.trim() !== name) {
    throw new CliError(`--${flag} needs an outcome name of 1 to 200 characters without leading or trailing whitespace.`);
  }
  return name;
}

export function outcomeGate(input: string): { name: string; margin?: number } {
  const separator = input.lastIndexOf("=");
  if (separator === -1) return { name: outcomeName(input, "outcome-gate") };
  const name = outcomeName(input.slice(0, separator), "outcome-gate");
  const raw = input.slice(separator + 1);
  const margin = Number(raw);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(margin)) {
    throw new CliError("--outcome-gate margin must be a finite, non-negative number.");
  }
  return { name, margin };
}

function storedOutcomes(value: unknown): (Policy & { name: string })[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(gate => policyObject(gate) && typeof gate.name === "string")) {
    throw new CliError("LittleDB returned invalid stored outcome gates.");
  }
  return value;
}

export function points(margin: number) {
  const n = Number((margin * 100).toPrecision(12));
  return `${n} ${n === 1 ? "point" : "points"}`;
}

export async function readPolicy(request: Request, flags: Record<string, string>, ref?: string) {
  const target = ref === undefined ? "/settings" : `/subjects/${ref}`;

  const agentView = ref === undefined ? undefined : await request<AgentPolicy>(flags, "GET", target);
  const projectView = ref === undefined ? await request<ProjectPolicy>(flags, "GET", "/settings") : undefined;

  const effective = agentView ? agentView.policy : projectView?.effectivePolicy;
  return { request, flags, target, agentView, projectView, effective };
}

// Both commands must edit the stored policy and submit the version from the same read.
export function policyEdit({ request, flags, target, agentView, projectView }: Awaited<ReturnType<typeof readPolicy>>) {
  const version = agentView ? agentView.policyVersion : projectView?.policyVersion;
  if (typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version)) {
    throw new CliError("This LittleDB server did not supply a policy version for a safe edit.");
  }
  if (agentView && agentView.policyOverride === undefined) throw new CliError("LittleDB did not return the agent override.");
  const stored = storedPolicy(agentView ? agentView.policyOverride : projectView?.settings.policy);
  const policy = { ...stored };
  async function save() {
    if (agentView && !/^sub_[a-z0-9]+$/i.test(agentView.subject?.id)) throw new CliError("LittleDB returned an invalid agent subject ID.");
    const path = agentView ? `/subjects/${agentView.subject.id}` : target;
    const reply = await request<{ ok?: boolean }>(flags, "PATCH", path, {
      policy: agentView && Object.keys(policy).length === 0 ? null : policy,
      expectedPolicyVersion: version,
    });
    if (reply.ok !== true) throw new CliError("LittleDB did not confirm the policy change.");
  }
  return { policy, save };
}

export function editOutcomes(policy: Policy, projectPolicy: unknown, addedGates: ReturnType<typeof outcomeGate>[], clearedGates = new Set<string>()) {
  const gates = storedPolicy(policy.gates);
  // The server merges objects but replaces arrays. Start from the inherited list if the agent has no list of its own.
  const projectGates = gates.outcomes == null ? storedPolicy(storedPolicy(projectPolicy).gates) : {};
  const previous = storedOutcomes(gates.outcomes ?? projectGates.outcomes);
  const outcomes = new Map(previous.map(gate => [gate.name, gate]));
  for (const name of clearedGates) outcomes.delete(name);
  for (const gate of addedGates) {
    const updated = { ...outcomes.get(gate.name), ...gate };
    if (gate.margin === undefined) delete updated.margin;
    outcomes.set(gate.name, updated);
  }
  const next = [...outcomes.values()];
  if (!isDeepStrictEqual(previous, next)) policy.gates = { ...gates, outcomes: next };
}

/** The lines that answers to the reviewer's questions added to `before` and that `after` no longer says. */
function lostAnswers(before: unknown, after: string) {
  if (typeof before !== "string") return [];
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  const kept = oneLine(after);
  return before.split("\n").map(oneLine).filter(line => /^- \d{4}-\d\d-\d\d, .+ \(#\d+\): ".+" /.test(line) && !kept.includes(line.slice(2)));
}

export async function runPolicy(argv: string[], request: Request, write: (line: string) => void) {
  const help = () => `Usage: ${commandHint(policyUsage.join("\n"))}`;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      agent: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
      "review-after-runs": { type: "string" }, "review-after-failed-runs": { type: "string" },
      "review-cooldown-hours": { type: "string" },
      goal: { type: "string" }, "deciding-score": { type: "string" }, instructions: { type: "string" },
      "clear-goal": { type: "boolean" }, "clear-deciding-score": { type: "boolean" }, "clear-instructions": { type: "boolean" },
      "outcome-gate": { type: "string", multiple: true }, "clear-outcome-gate": { type: "string", multiple: true },
      "goal-outcome": { type: "string" }, "clear-goal-outcome": { type: "boolean" },
      trial: { type: "string" }, "trial-min-runs": { type: "string" },
    } });
  } catch {
    throw new CliError(help());
  }
  const { values, positionals } = parsed;
  if (values.help) return write(help());
  const [action] = positionals;
  if (action === "keep") {
    const options = parsed.tokens.filter(token => token.kind === "option");
    if (positionals.length !== 1 || options.length > 1 || options.some(option => option.name !== "project")) {
      throw new CliError(help());
    }
    const flags = values.project === undefined ? {} : { project: values.project };
    const reply = await request<unknown>(flags, "PATCH", "/settings", { rulesChosenAt: true });
    const chosenAt = policyObject(reply) && reply.ok === true && policyObject(reply.settings)
      ? reply.settings.rulesChosenAt
      : undefined;
    if (typeof chosenAt !== "number" || !Number.isSafeInteger(chosenAt) || chosenAt <= 0) {
      throw new CliError("LittleDB did not confirm that it kept the project rules. Check the server version.");
    }
    return write("Current project rules kept.");
  }
  const edits = fields.filter(field => values[field] !== undefined || values[`clear-${field}`]);
  const reviewEdits: Record<string, number> = {};
  for (const [flag, key] of reviewFields) {
    const raw = values[flag];
    if (raw === undefined) continue;
    const value = Number(raw);
    if (key === "cooldownHours") {
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(value)) {
        throw new CliError(`--${flag} needs a nonnegative number of hours.`);
      }
    } else if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
      throw new CliError(`--${flag} needs a nonnegative integer.`);
    }
    reviewEdits[key] = value;
  }
  const editingReview = Object.keys(reviewEdits).length > 0;
  if (editingReview) {
    const options = parsed.tokens.flatMap(token => token.kind === "option" &&
      token.name !== "outcome-gate" && token.name !== "clear-outcome-gate" ? [token.name] : []);
    if (new Set(options).size !== options.length) throw new CliError(help());
  }
  const gateEdits = Boolean(values["outcome-gate"]?.length || values["clear-outcome-gate"]?.length);
  const { trial, "trial-min-runs": trialMinRuns } = values;
  const hasEdits = edits.length > 0 || editingReview || gateEdits || trial !== undefined || trialMinRuns !== undefined;
  if (positionals.length !== 1 || (action !== "show" && action !== "set") ||
      (action === "show" && hasEdits) || (action === "set" && (!hasEdits || values.json))) {
    throw new CliError(help());
  }
  for (const field of edits) {
    if (values[field] !== undefined && values[`clear-${field}`]) {
      throw new CliError(`Choose either --${field} or --clear-${field}.`);
    }
  }
  const addedGates = values["outcome-gate"]?.map(outcomeGate) ?? [];
  const clearedGates = new Set(values["clear-outcome-gate"]?.map(name => outcomeName(name, "clear-outcome-gate")));
  for (const { name } of addedGates) {
    if (clearedGates.has(name)) throw new CliError(`Choose either --outcome-gate or --clear-outcome-gate for "${name}".`);
  }
  const goalOutcome = values["goal-outcome"] === undefined ? undefined : outcomeName(values["goal-outcome"], "goal-outcome");
  if (trial !== undefined && trial !== "on" && trial !== "off") throw new CliError("--trial needs on or off.");
  const minRuns = Number(trialMinRuns);
  if (trialMinRuns !== undefined && (!/^\d+$/.test(trialMinRuns) || !Number.isSafeInteger(minRuns) || minRuns < 5)) {
    throw new CliError("--trial-min-runs needs a whole number of at least 5.");
  }
  const { agent, project } = values;
  if (agent !== undefined && !NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const flags = project === undefined ? {} : { project };
  const note = values.instructions === undefined ? undefined : await instructions(values.instructions);
  const view = await readPolicy(request, flags, agent === undefined ? undefined : `harness:${agent}`);
  const { agentView, projectView, effective } = view;
  if (action === "show") {
    const policy = effective;
    if (!policyObject(policy)) throw new CliError("LittleDB did not return the effective policy.");
    if (agentView && agentView.projectPolicy === undefined) {
      throw new CliError("LittleDB did not return the agent policy's project source.");
    }
    const projectPolicy = agentView ? agentView.projectPolicy : projectView?.settings.policy;
    const sources = sourcesFor(policy, storedPolicy(projectPolicy), storedPolicy(agentView?.policyOverride));
    if (values.json) return write(JSON.stringify({ policy, sources }, null, 2));
    function print(value: Policy, parent = "") {
      for (const [key, child] of Object.entries(value)) {
        const path = parent ? `${parent}.${key}` : key;
        if (path === "gates.limits" && Array.isArray(child) && child.length) {
          for (const { score, margin } of child) {
            write(`${path} (${sources[path]?.join(" + ")}) ${JSON.stringify(score)} = ${points(margin)}`);
          }
        } else if (policyObject(child)) print(child, path);
        else write(`${path} (${sources[path]?.join(" + ")}) = ${JSON.stringify(child, null, Array.isArray(child) ? 2 : 0)}`);
      }
    }
    return print(policy);
  }

  const { policy, save } = policyEdit(view);
  if (editingReview) {
    if (!policyObject(effective) || !policyObject(effective.review) || (agentView && agentView.policyOverride === undefined)) {
      throw new CliError("This LittleDB server did not return a run-based review policy. Check the server version.");
    }
    policy.review = { ...storedPolicy(policy.review), ...reviewEdits };
  }
  if (edits.includes("goal") || edits.includes("deciding-score") || edits.includes("goal-outcome")) {
    const goal = { ...storedPolicy(policy.goal) };
    if (values["clear-goal"]) delete goal.text;
    else if (values.goal !== undefined) goal.text = values.goal;
    if (values["clear-deciding-score"]) delete goal.metric;
    else if (values["deciding-score"] !== undefined) goal.metric = values["deciding-score"];
    if (values["clear-goal-outcome"]) delete goal.outcome;
    else if (goalOutcome !== undefined) goal.outcome = goalOutcome;
    if (Object.keys(goal).length) policy.goal = goal;
    else delete policy.goal;
  }
  const lost = edits.includes("instructions") ? lostAnswers(policy.instructions, note ?? "") : [];
  if (values["clear-instructions"]) delete policy.instructions;
  else if (note !== undefined) policy.instructions = note;
  if (gateEdits) editOutcomes(policy, agentView?.projectPolicy, addedGates, clearedGates);
  if (trial !== undefined) policy.evaluation = { ...storedPolicy(policy.evaluation), trial: trial === "on" };
  if (trialMinRuns !== undefined) policy.trial = { ...storedPolicy(policy.trial), minRuns };

  await save();
  write(agent ? `Policy saved for ${agent}.` : "Project policy saved.");
  if (lost.length) {
    write("These answers are no longer in the business rules. To keep them, save the rules again with these lines:");
    for (const line of lost) write(printable(line));
  }
}
