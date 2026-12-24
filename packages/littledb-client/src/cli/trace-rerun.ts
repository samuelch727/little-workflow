import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, type Flags } from "./auth.js";
import { readTextArgument } from "./improvement.js";
import { commandHint } from "./messages.js";
import { ApiError } from "./service-api.js";
import { jsonObject, savedValue, traceCompareId } from "./trace-compare-steps.js";

export const traceRerunUsage = [
  "traces rerun <trace> [--instructions <text|@file|->] [--model <provider/model>] [--reasoning <level>] [--project <slug>] [--json]",
  "traces rerun <trace> --list|--stop [--project <slug>] [--json]",
];

type Request = (flags: Flags, method: string, path: string, body?: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
type Write = (line: string) => void;

const LEVELS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
const POLL_MS = 2_000;
/** The steps of a finished try can reach LittleDB a moment after its answer. */
const STEPS_TRIES = 20;

const settings = z.object({ instructions: z.string().nullable(), model: z.string(), reasoning: z.union([z.string(), z.object({ custom: z.string() })]) });
const rerun = z.object({
  id: z.string().min(1), createdAt: z.number(), baseVersionId: z.string().nullable(), settings: settings.nullable(),
  status: z.enum(["held", "waiting", "running", "done", "failed", "canceled"]), scoring: z.boolean(),
  error: z.string().nullable(), traceId: z.string().nullable(), output: z.unknown(),
  worker: z.object({ waiting: z.boolean(), reason: z.string().optional() }).nullable(),
});
const reruns = z.object({
  agent: z.string().nullable(), live: settings.extend({ id: z.string().min(1), number: z.number() }).nullable(), tries: z.array(rerun),
});
const answered = z.object({
  trace: z.object({
    id: z.string(), output: z.unknown(), durationMs: z.number().nullable(), costUsd: z.number(),
    inputTokens: z.number().optional(), outputTokens: z.number().optional(),
  }),
  spans: z.array(z.object({ type: z.string(), name: z.string(), attributes: z.object({ stubbed: z.boolean().optional() }).nullish() })),
  scores: z.array(z.object({
    evaluatorId: z.string().nullish(), name: z.string(), value: z.number().nullable(), label: z.string().nullish(), createdAt: z.union([z.string(), z.number()]),
  })),
});
type Try = z.infer<typeof rerun>;
type Live = NonNullable<z.infer<typeof reruns>["live"]>;
type Change = { instructions?: string; model?: string; reasoning?: string | { custom: string } };

const isOpen = ({ status }: Try) => status === "held" || status === "waiting" || status === "running";

function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new CliError("LittleDB returned an unexpected response.");
  return result.data;
}

/** Answers come from a model: keep their lines, and nothing that could steer the terminal. */
function printable(text: string): string {
  return text.replace(/(?![\n\t])[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, value => `\\u${value.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

function answerText(value: unknown): string {
  const saved = savedValue(value);
  if (saved === undefined) return "(no text saved)";
  const text = jsonObject(saved) && typeof saved.text === "string" ? saved.text : saved;
  return printable(typeof text === "string" ? text : JSON.stringify(text, null, 2));
}

function reasoningValue(level: string): string | { custom: string } {
  if (LEVELS.includes(level)) return level;
  const custom = /^custom:([A-Za-z0-9-]{1,24})$/.exec(level)?.[1];
  if (!custom) throw new CliError(`Use --reasoning ${LEVELS.join("|")} or custom:<value>.`);
  return { custom };
}

const reasoningText = (value: string | { custom: string }) => typeof value === "string" ? value : value.custom;
const listed = (names: string[]) => names.length > 2 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join(" and ");

/** What one answer took, how its evals scored it, and which tools really ran. */
function facts({ trace, spans, scores }: z.infer<typeof answered>) {
  const evals = new Map<string, (typeof scores)[number]>();
  for (const score of scores) {
    const seen = score.evaluatorId ? evals.get(score.evaluatorId) : undefined;
    if (score.evaluatorId && (!seen || new Date(score.createdAt) > new Date(seen.createdAt))) evals.set(score.evaluatorId, score);
  }
  const tools = spans.filter(span => span.type === "tool");
  const names = (stubbed: boolean) => [...new Set(tools.filter(tool => (tool.attributes?.stubbed === true) === stubbed).map(tool => tool.name))];
  return {
    durationMs: trace.durationMs,
    // A run with tokens and no cost has no known price.
    costUsd: trace.costUsd === 0 && (trace.inputTokens ?? 0) + (trace.outputTokens ?? 0) > 0 ? null : trace.costUsd,
    evals: [...evals].map(([id, { name, value, label }]) => ({ id, name, value, label: label ?? null })),
    tools: { ran: names(false), pretended: names(true) },
  };
}
type Facts = ReturnType<typeof facts>;

function numbers(run: Facts | undefined): string {
  if (!run) return "";
  const parts = [
    ...(run.durationMs === null ? [] : [`${(run.durationMs / 1000).toFixed(1)} s`]),
    ...(run.costUsd === null ? ["no known price"] : [`$${Number(run.costUsd.toPrecision(3))}`]),
  ];
  return ` (${parts.join(", ")})`;
}

function verdict(score: Facts["evals"][number] | undefined): string {
  if (!score) return "no result";
  if (score.value === 1) return "Passed";
  if (score.value === 0) return "Didn't pass";
  return score.value === null ? printable(score.label ?? "no result") : `${Number((score.value * 100).toFixed(1))}%`;
}

function progress(t: Try, agent: string): string {
  if (t.status === "held") return "Waiting for room under your project's spending limit. It goes on by itself.";
  if (t.status === "running") return "Answering.";
  if (t.status === "done") return "It answered. Its evals are running.";
  if (t.worker?.reason) return `This deployment can't run hosted evals. ${printable(t.worker.reason)}`;
  // LittleDB's own workers look once a minute, so a new try says nothing about them yet.
  return t.worker?.waiting && Date.now() - t.createdAt > 60_000
    ? `No eval worker is asking for this try. It waits until your app runs one, for example db.evalWorker({ subjects: ["harness:${agent}"] }).`
    : "Starting.";
}

const STATUS = { held: "Waiting for a spending limit", waiting: "Starting", running: "Answering", done: "Answered", failed: "Failed", canceled: "Stopped" };

function listText(id: string, live: Live | null, tries: Try[]): string {
  if (!tries.length) return "Nothing was tried on this run yet.";
  return tries.map((t, i) => {
    const from = !live || t.baseVersionId !== live.id ? ", from an earlier version" : t.settings?.instructions === live.instructions ? "" : ", changed instructions";
    const tried = t.settings ? `${printable(t.settings.model)}, reasoning ${printable(reasoningText(t.settings.reasoning))}${from}` : "";
    const line = t.status === "done" ? answerText(t.output) : t.status === "failed" ? printable(t.error ?? "It ended without an answer.") : "";
    const first = line.split("\n", 1)[0]!;
    return [
      `${tries.length - i}  ${t.scoring ? "Evals running" : STATUS[t.status]}  ${new Date(t.createdAt).toISOString()}  ${tried}`,
      ...(line ? [`   ${first.length > 100 || first !== line ? `${first.slice(0, 100)}…` : line}`] : []),
      ...(t.traceId && t.status === "done" ? [`   ${commandHint(`traces compare ${id} ${t.traceId}`)}`] : []),
    ].join("\n");
  }).join("\n");
}

/** "Try a change" from the terminal: a run's agent answers the same message again, beside its old answer. */
export async function runTraceRerun(argv: string[], request: Request, write: Write, status: Write, wait: typeof sleep = sleep) {
  const usage = `Usage: ${traceRerunUsage.map(line => commandHint(line)).join("\n       ")}`;
  let parsed;
  try {
    const once = { type: "string", multiple: true } as const;
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      instructions: once, model: once, reasoning: once, project: once,
      list: { type: "boolean" }, stop: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch { throw new CliError(usage); }
  const { list, stop, json, help, ...texts } = parsed.values;
  if (help) return write(usage);
  const id = traceCompareId(parsed.positionals[0]);
  const given = Object.entries(texts);
  if (parsed.positionals.length !== 1 || !id || (list && stop) || given.some(([, value]) => value.length !== 1 || !value[0]?.trim()) ||
      ((list || stop) && given.some(([name]) => name !== "project"))) throw new CliError(usage);
  const [project, instructions, model, reasoning] = [texts.project, texts.instructions, texts.model, texts.reasoning].map(value => value?.[0]);
  const change: Change = {
    ...(reasoning === undefined ? {} : { reasoning: reasoningValue(reasoning) }),
    ...(model === undefined ? {} : { model }),
    ...(instructions === undefined ? {} : { instructions: await readTextArgument(instructions) }),
  };
  const flags: Flags = project === undefined ? {} : { project };
  const path = `/traces/${encodeURIComponent(id)}`;
  const show = (value: unknown) => write(JSON.stringify(value, null, 2));
  const read = async (signal?: AbortSignal) => checked(reruns, await request(flags, "GET", `${path}/tries`, undefined, signal ? { signal } : undefined));

  const { agent, live, tries } = await read();
  if (list) return json ? show({ agent, live, tries }) : write(listText(id, live, tries));
  if (stop) {
    const going = tries.find(isOpen);
    if (!going) throw new CliError("No try is going on this run.");
    await request(flags, "POST", `/experiments/${encodeURIComponent(going.id)}/cancel`);
    return json ? show({ id: going.id, status: "canceled" }) : write("Stopped.");
  }
  if (!agent) throw new CliError("This run isn't an answer of one of the project's agents.");
  if (!live) throw new CliError("This agent has no live version to change.");

  const started = checked(z.object({ id: z.string().min(1) }), await request(flags, "POST", `${path}/tries`, { baseVersionId: live.id, ...change }));
  const names = Object.keys(change);
  const what = `${agent} v${live.number}${names.length ? ` with changed ${listed(["instructions", "model", "reasoning"].filter(name => names.includes(name)))}` : ", unchanged"}`;
  status(`${what} answers the same message again. Tools that change things only pretend to.`);

  const abort = new AbortController();
  const leave = () => { abort.abort(); };
  // `on`, not `once`: behind a proxy, one Ctrl-C reaches this process twice (proxy.ts).
  process.on("SIGINT", leave);
  process.on("SIGTERM", leave);
  try {
    // No limit of its own: a try can wait for a spending limit or a worker. Ctrl-C leaves it running.
    let last = "";
    const say = (line: string) => {
      if (line !== last) status(line);
      last = line;
    };
    const again = async <T>(get: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await get();
      } catch (error) {
        // An update or a lost connection passes. A refusal doesn't.
        if (abort.signal.aborted || (error instanceof ApiError ? error.status < 500 && error.status !== 429 : error instanceof CliError)) throw error;
        say("LittleDB didn't answer. Asking again.");
        return undefined;
      }
    };
    let t: Try | undefined;
    for (;;) {
      const page = await again(() => read(abort.signal));
      if (page) {
        t = page.tries.find(one => one.id === started.id);
        if (!t) throw new CliError("This try is gone.");
        if (!isOpen(t) && !t.scoring) break;
        say(progress(t, agent));
      }
      await wait(POLL_MS, undefined, { signal: abort.signal });
    }

    const readRun = async (trace: string, tries: number): Promise<z.infer<typeof answered> | undefined> => {
      for (let i = 1; ; i++) {
        try {
          return checked(answered, await request(flags, "GET", `/traces/${encodeURIComponent(trace)}`, undefined, { signal: abort.signal }));
        } catch (error) {
          if (abort.signal.aborted) throw error;
          if (i >= tries) return undefined;
        }
        await wait(POLL_MS, undefined, { signal: abort.signal });
      }
    };
    const old = await readRun(id, 3);
    const now = t.status === "done" && t.traceId ? await readRun(t.traceId, STEPS_TRIES) : undefined;
    const [before, after] = [old && facts(old), now && facts(now)];
    const output = t.output ?? now?.trace.output ?? null;
    if (json) {
      show({
        agent, version: { id: live.id, number: live.number },
        before: { traceId: id, output: old?.trace.output ?? null, ...before },
        try: { id: t.id, status: t.status, error: t.error, traceId: t.traceId, settings: t.settings, output, ...after },
      });
      if (t.status !== "done") process.exitCode = 1;
      return;
    }
    if (t.status !== "done") throw new CliError(t.status === "failed" ? printable(t.error ?? "It ended without an answer.") : "Stopped before it answered.");
    const evals = new Map([...before?.evals ?? [], ...after?.evals ?? []].map(score => [score.id, score.name]));
    write([
      `Before${numbers(before)}`, answerText(old?.trace.output), "",
      `Now, ${what}${numbers(after)}`, answerText(output), "",
      ...[...evals].map(([key, name]) => `${printable(name)}: ${verdict(before?.evals.find(score => score.id === key))} before, ${verdict(after?.evals.find(score => score.id === key))} now`),
      ...(after?.tools.ran.length ? [`Tools that ran: ${printable(after.tools.ran.join(", "))}`] : []),
      ...(after?.tools.pretended.length ? [`Tools that only pretended: ${printable(after.tools.pretended.join(", "))}`] : []),
      ...(now && t.traceId ? [`Compare every step: ${commandHint(`traces compare ${id} ${t.traceId}`)}`] : ["Its steps are gone."]),
    ].join("\n"));
  } catch (error) {
    if (!abort.signal.aborted) throw error;
    process.exitCode = 130;
    status(`The try goes on. See it with ${commandHint(`traces rerun ${id} --list`)}, or stop it with --stop.`);
  } finally {
    process.removeListener("SIGINT", leave);
    process.removeListener("SIGTERM", leave);
  }
}
