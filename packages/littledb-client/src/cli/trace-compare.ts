import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError } from "./auth.js";
import { commandHint } from "./messages.js";
import {
  alignSteps, comparisonSteps, countSteps, hasRecordedStepText, savedValue, stepName, traceCompareId, type AlignedStep, type Step,
} from "./trace-compare-steps.js";

export const traceCompareUsage = "traces compare <a> <b> [--project <slug>] [--json]";

const span = z.object({
  id: z.string(), traceId: z.string(), projectId: z.string().optional(), parentId: z.string().nullable(),
  name: z.string(), type: z.string(), status: z.string(), startTime: z.string(),
  model: z.string().nullable(), durationMs: z.number().nullable(), costUsd: z.number(),
  input: z.unknown().optional(), output: z.unknown().optional(), inputTokens: z.number().optional(), outputTokens: z.number().optional(),
  attributes: z.object({ journalSequence: z.number().optional(), step: z.number().optional(), reasoning: z.string().optional() }).optional(),
});

const detail = z.object({
  trace: z.object({
    projectId: z.string().min(1), id: z.string(), name: z.string().nullable(), harness: z.string().nullable(), workflow: z.string().nullable(),
    status: z.string(), startTime: z.string(), durationMs: z.number().nullable(), costUsd: z.number(), spanCount: z.number(),
    inputTokens: z.number().optional(), outputTokens: z.number().optional(), input: z.unknown().optional(), output: z.unknown().optional(),
  }),
  spans: z.array(span).max(5000),
  scores: z.array(z.object({ traceId: z.string(), source: z.string(), name: z.string(), value: z.number().nullable() })),
  subject: z.object({ name: z.string(), slug: z.string() }).nullish(),
  version: z.object({ number: z.number() }).nullish(),
});

type Run = {
  id: string; title: string; status: string; startTime: string; durationMs: number | null;
  costUsd: number | null; verdict: "Passed" | "Didn’t pass" | undefined; stepCount: number; hasText: boolean; truncated: boolean;
};
type Read = { run: Run; steps: Step[]; projectId: string };
type Request = (path: string, project?: string) => Promise<unknown>;

async function readRun(request: Request, id: string, project?: string): Promise<Read | undefined> {
  try {
    const result = detail.safeParse(await request(`/traces/${encodeURIComponent(id)}`, project));
    if (!result.success) return;
    const { trace, spans, scores, subject, version } = result.data;
    if (trace.id !== id || spans.some(span => span.traceId !== id || (span.projectId && span.projectId !== trace.projectId))) return;
    const order = (span: z.infer<typeof detail>["spans"][number]) => span.attributes?.journalSequence ??
      (span.attributes?.step === undefined ? Infinity : span.attributes.step * 2 + Number(span.type === "tool"));
    const sorted = spans.sort((a, b) =>
      Date.parse(a.startTime) - Date.parse(b.startTime) || order(a) - order(b) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
    const steps = comparisonSteps(sorted.map(({ id, parentId, type, name, status, model, durationMs, costUsd, input, output, inputTokens, outputTokens, attributes }) =>
      ({ id, parentId, type, name, status, model, durationMs, costUsd: recordedCost(costUsd, inputTokens, outputTokens), input, output,
        ...(attributes && { attributes }) })));
    const votes = new Set(scores.filter(score => score.traceId === trace.id && score.name === "quality" && score.source === "human" &&
      (score.value === 0 || score.value === 1)).map(score => score.value));
    const name = trace.name?.trim();
    const title = name && !["turn", "session", "trace", "root", "run"].includes(name.toLowerCase()) ? name :
      subject?.name?.trim() || subject?.slug || trace.workflow || trace.harness || name || "Trace";
    return { projectId: trace.projectId, steps, run: {
      id, title: title + (!version ? "" : version.number > 0 ? ` v${version.number}` : ", changed"), status: trace.status, startTime: trace.startTime,
      durationMs: trace.durationMs, costUsd: recordedCost(trace.costUsd, trace.inputTokens, trace.outputTokens), stepCount: countSteps(steps), truncated: trace.spanCount > spans.length,
      verdict: votes.size === 1 ? votes.has(1) ? "Passed" : "Didn’t pass" : undefined,
      hasText: savedValue(trace.input) !== undefined || savedValue(trace.output) !== undefined || hasRecordedStepText(steps),
    } };
  } catch {
    // Existing trace reads may fail independently. Never write service diagnostics.
    return undefined;
  }
}

function recordedCost(cost: number, input = 0, output = 0): number | null {
  return cost === 0 && input + output > 0 ? null : cost;
}

function costText(cost: number | null): string {
  return cost === null ? "Unpriced" : `$${cost}`;
}

/** One line that can't steer the terminal. */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, value => `\\u${value.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

function textRows(rows: AlignedStep[], compared: boolean, indent = ""): string[] {
  return rows.flatMap(row => {
    const name = stepName((row.a ?? row.b)!.span);
    const changes = compared ? (row.changes.length ? row.changes.join(", ") : "No recorded difference") : "";
    const sides = (["a", "b"] as const).map(key => {
      const span = row[key]?.span;
      if (!span) return `  ${key.toUpperCase()}  ${compared ? "Not called" : "Run unavailable"}`;
      const timing = span.durationMs === null ? "—" : `${span.durationMs} ms`;
      const inputs = span.input === undefined ? "" : ` · Input ${printable(JSON.stringify(span.input))}`;
      const outputs = span.output === undefined ? "" : ` · Answer ${printable(JSON.stringify(span.output))}`;
      const cost = span.type === "tool" && span.costUsd === 0 ? "" : ` · ${costText(span.costUsd)}`;
      const values = (span.type === "llm" ? outputs + inputs : inputs + outputs) || " · Called";
      return `  ${key.toUpperCase()}  ${timing}${cost} · ${printable(span.status)}${span.model ? ` · ${printable(span.model)}` : ""}${values}`;
    });
    return [`${indent}${printable(name)}${changes ? ` (${changes})` : ""}`, ...sides.map(line => indent + line),
      ...textRows(row.children, compared, indent + "  ")];
  });
}

type JsonRow = { a: Step["span"] | null; b: Step["span"] | null; changes: AlignedStep["changes"]; steps: JsonRow[] };

function jsonRows(rows: AlignedStep[]): JsonRow[] {
  const jsonSpan = (step?: Step) => step ? { ...step.span, name: stepName(step.span) } : null;
  return rows.map(row => ({ a: jsonSpan(row.a), b: jsonSpan(row.b), changes: row.changes, steps: jsonRows(row.children) }));
}

export async function runTraceCompare(argv: string[], request: Request, write: (text: string) => void) {
  const usage = `Usage: ${commandHint(traceCompareUsage)}`;
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: {
      project: { type: "string", multiple: true }, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch { throw new CliError(usage); }
  if (args.values.help) return write(usage);
  const [a, b] = args.positionals.map(traceCompareId);
  const [project] = args.values.project ?? [];
  if (args.positionals.length !== 2 || !a || !b || (args.values.project && (args.values.project.length !== 1 || !project?.trim()))) {
    throw new CliError(usage);
  }

  const [left, right] = await Promise.all([readRun(request, a, project), readRun(request, b, project)]);
  if (left && right && left.projectId !== right.projectId) throw new CliError("LittleDB returned runs from different projects.");
  if (!left && !right) throw new CliError("Run A unavailable. Run B unavailable.");
  const compared = !!left && !!right;
  const steps = alignSteps(left?.steps ?? [], right?.steps ?? []);
  if (args.values.json) {
    return write(JSON.stringify({ a: left?.run ?? { status: "unavailable" }, b: right?.run ?? { status: "unavailable" }, steps: jsonRows(steps) }, null, 2));
  }
  const heading = (side: string, run?: Run) => run ?
    `${side}  ${printable(run.title)} · ${run.verdict ?? printable(run.status)} · ${run.durationMs ?? "—"} ms · ${costText(run.costUsd)} · ${run.stepCount} ${run.stepCount === 1 ? "step" : "steps"}${run.hasText ? "" : "\n   Text wasn't saved for this run"}${run.truncated ? "\n   Only the first recorded steps are available." : ""}` :
    `${side}  Run unavailable`;
  write([heading("A", left?.run), heading("B", right?.run), "", ...textRows(steps, compared)].join("\n"));
}
