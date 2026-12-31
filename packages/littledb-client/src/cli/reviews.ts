import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, type Flags } from "./auth.js";
import { readTextArgument } from "./improvement.js";
import { commandHint } from "./messages.js";
import { printable } from "./trace-compare.js";

const forms = {
  start: "<agent> [--group <name>=<value> ... | --shared] [--focus <text|@file|->] [--max-cost <usd>]",
  list: "[<agent>] [--limit <n>]",
  show: "<review>",
  stop: "<review>",
} as const;
type Action = keyof typeof forms;
const line = (action: Action) => `reviews ${action} ${forms[action]} [--project <slug>] [--json]`;
export const reviewsUsage = (Object.keys(forms) as Action[]).map(line);
export const isReviewsCommand = (group?: string, action?: string): action is Action =>
  group === "reviews" && action !== undefined && Object.hasOwn(forms, action);

type Request = (flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>;
type Write = (line: string) => void;

const who = z.record(z.string(), z.string());
const run = z.object({
  id: z.string().min(1), status: z.string(), reads: who.optional(), proposals: z.number(), error: z.string().nullable(),
});
const listed = run.extend({
  subject_slug: z.string().nullable(), started_at: z.string(), wrote: z.number().optional(), issues: z.number().nullish(),
});
const detail = run.extend({
  startedAt: z.string(), notes: z.string().nullable(),
  additions: z.array(z.object({ kind: z.string(), name: z.string(), title: z.string().nullish(), who, state: z.string() })).default([]),
  scopedIssues: z.array(z.object({ title: z.string(), summary: z.string(), onlyHere: z.boolean().optional(), traceIds: z.array(z.string()) })).default([]),
  narrower: z.array(who).default([]),
  answers: z.array(z.object({ question: z.string(), answer: z.string() })).default([]),
  asked: z.array(z.object({ text: z.string(), open: z.boolean() })).default([]),
  counts: z.object({
    problems: z.array(z.object({ kind: z.string(), target: z.string(), groups: z.number() })),
    questions: z.array(z.object({ text: z.string(), answers: z.array(z.object({ answer: z.string(), groups: z.number().nullable() })) })),
  }).optional(),
});
type Detail = z.output<typeof detail>;

function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new CliError("LittleDB returned an unexpected response.");
  return result.data;
}

/** A bare name is an agent. Anything else says its kind, such as workflow:orders. */
function subjectOf(name: string) {
  if (NAME_PATTERN.test(name)) return `harness:${name}`;
  if (/^[a-z]+:[A-Za-z0-9_.-]+$/.test(name)) return name;
  throw new CliError("Name an agent of this project.");
}

function groupsOf(pairs: readonly string[]) {
  const groups: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    const name = pair.slice(0, at), value = pair.slice(at + 1).trim();
    if (at < 1 || !value || Object.hasOwn(groups, name)) {
      throw new CliError("--group needs a name and its value once for each name, such as --group customer=acme.");
    }
    groups[name] = value;
  }
  return groups;
}

const words = (groups: Record<string, string>) => Object.entries(groups).map(([name, value]) => `${name} ${value}`).join(", ");
/** Whose runs a review read. Nothing where no group keeps things apart: it read them all. */
const whose = (reads: Record<string, string> | undefined) =>
  reads === undefined ? [] : [Object.keys(reads).length ? words(reads) : "shared agent"];
const amount = (count: number | null | undefined, one: string, many: string) => count ? [`${count} ${count === 1 ? one : many}`] : [];
const quoted = (value: string) => /^[A-Za-z0-9_.:@=-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** What a review came to, a heading and its lines for each kind of finding. */
function findings(review: Detail, proposals: { id: string; title: string }[], narrower: (groups: Record<string, string>) => string): string[] {
  const part = (title: string, lines: string[]) => lines.length ? [title, ...lines.map(text => `  ${text}`)] : [];
  const { counts } = review;
  const lines = [
    ...part("Proposed for everyone", proposals.map(({ id, title }) => `${id} ${title}`)),
    ...part("Wrote", review.additions.map(a => `${a.kind} ${a.title || a.name} for ${words(a.who) || "everyone"}, ${a.state}`)),
    ...part("Goes wrong here", review.scopedIssues.map(issue =>
      `${issue.title}: ${issue.summary}${issue.onlyHere ? " Only here." : ""}${issue.traceIds.length ? ` (${issue.traceIds.join(", ")})` : ""}`)),
    ...part("Only for some of them", review.narrower.flatMap(groups => [words(groups), `  ${narrower(groups)}`])),
    ...part("Answered for the shared agent", review.answers.map(({ question, answer }) => `${question} ${answer}`)),
    ...part("The same in several groups", (counts?.problems ?? []).map(({ kind, target, groups }) =>
      `${kind.replaceAll("_", " ")}${target ? `, ${target}` : ""}: ${groups}`)),
    ...part("What the groups answered", (counts?.questions ?? []).map(({ text, answers }) =>
      `${text} ${answers.map(({ answer, groups }) => `${answer} ${groups ?? "under 3"}`).join(", ")}`)),
    ...part("Asked every group", review.asked.map(({ text, open }) => `${text} ${open ? "Waits for answers." : "Answered."}`)),
  ];
  return lines.length ? lines : review.status === "completed" && !review.notes ? ["Nothing to change."] : [];
}

export async function runReviews(argv: string[], request: Request, write: Write, hint: Write) {
  const action = argv[0] as Action;
  const usage = `Usage: ${commandHint(line(action))}`;
  const invalid = () => new CliError(usage);
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, tokens: true, options: {
      project: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" }, verbose: { type: "boolean" },
      group: { type: "string", multiple: true }, shared: { type: "boolean" }, focus: { type: "string" }, "max-cost": { type: "string" },
      limit: { type: "string" },
    } });
  } catch { throw invalid(); }
  const { values } = parsed;
  if (values.help) return write([usage, ...(action === "start" ? [
    "",
    "Where groups keep things apart, a review reads the runs of one group (--group) or is about the shared agent (--shared).",
    "Name every group that keeps things apart and is inside no other. A person is --group person=<id>.",
  ] : [])].join("\n"));
  const given = parsed.tokens.flatMap(token => token.kind === "option" && token.name !== "group" ? [token.name] : []);
  const own = action === "start" ? ["group", "shared", "focus", "max-cost"] : action === "list" ? ["limit"] : [];
  const [name, ...rest] = parsed.positionals;
  if (new Set(given).size !== given.length || rest.length ||
      Object.keys(values).some(flag => !["project", "json", "verbose", ...own].includes(flag)) || (name === undefined ? action !== "list" : !name.trim()) ||
      Object.values(values).some(value => typeof value === "string" && !value.trim())) throw invalid();
  const { project, json } = values;
  const flags: Flags = project === undefined ? {} : { project };
  const inProject = project === undefined ? "" : ` --project ${project}`;
  const show = (value: unknown) => write(JSON.stringify(value, null, 2));
  const path = (id: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new CliError("Invalid review ID. See the reviews with reviews list.");
    return `/reviews/${id}`;
  };

  switch (action) {
    case "start": {
      const subject = subjectOf(name!);
      if (values.group && values.shared) throw invalid();
      const groups = values.group && groupsOf(values.group);
      const maxCostUsd = values["max-cost"] === undefined ? undefined : Number(values["max-cost"]);
      if (maxCostUsd !== undefined && !Number.isFinite(maxCostUsd)) throw invalid();
      const focus = values.focus === undefined ? undefined : (await readTextArgument(values.focus)).trim();
      if (focus === "") throw invalid();
      const { id } = checked(z.object({ id: z.string().min(1) }), await request(flags, "POST", "/reviews", {
        subject, groups, shared: values.shared, focus, maxCostUsd,
      }));
      if (json) show({ id });
      else write(`Started ${id}.`);
      return hint(`See what it finds with ${commandHint(`reviews show ${id}${inProject}`)}.`);
    }
    case "list": {
      const query = new URLSearchParams({ limit: values.limit ?? "20", ...(name !== undefined && { subject: subjectOf(name) }) });
      const page = await request(flags, "GET", `/reviews?${query}`);
      if (json) return show(page);
      const { reviews } = checked(z.object({ reviews: z.array(listed) }), page);
      if (!reviews.length) return write("No reviews yet.");
      for (const review of reviews) write(printable([
        review.id, ...(review.subject_slug ? [review.subject_slug] : []), ...whose(review.reads), review.status, review.started_at.slice(0, 10),
        ...amount(review.proposals, "proposal", "proposals"), ...amount(review.issues, "issue", "issues"),
        ...amount(review.wrote, "rule or skill written", "rules and skills written"),
      ].join(" · ")));
      return;
    }
    case "show": {
      const answer = await request(flags, "GET", path(name!));
      if (json) return show(answer);
      const { review, proposals } = checked(z.object({ review: detail, proposals: z.array(z.object({ id: z.string(), title: z.string() })) }), answer);
      write(printable([review.id, ...whose(review.reads), review.status, review.startedAt.slice(0, 10)].join(" · ")));
      const narrower = (groups: Record<string, string>) => commandHint(
        `reviews start <agent>${Object.entries(groups).map(([key, value]) => ` --group ${quoted(`${key}=${value}`)}`).join("")}${inProject}`);
      for (const text of findings(review, proposals, narrower)) write(printable(text));
      for (const text of (review.notes ?? "").split("\n").filter(text => text.trim())) write(printable(text));
      if (review.error) write(printable(`It stopped: ${review.error}`));
      return;
    }
    case "stop": {
      const answer = await request(flags, "POST", `${path(name!)}/stop`);
      if (json) return show(answer);
      return write(`${name} stops.`);
    }
  }
}
