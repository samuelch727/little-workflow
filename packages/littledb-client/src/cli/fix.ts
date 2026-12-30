import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, safeMessage, type Flags } from "./auth.js";
import { commandHint } from "./messages.js";
import { askForFix } from "./personal.js";
import { ApiError } from "./service-api.js";
import { printable } from "./trace-compare.js";

export const fixUsage = [
  'fix "<what\'s wrong>" --agent <slug> [--project <slug>] [--no-wait] [--json]',
  "fix status <issue> [--project <slug>] [--json]",
  "fix list [--agent <slug>] [--project <slug>] [--json]",
  "fix check <issue> [--project <slug>] [--json]",
  "fix review <issue> [--project <slug>] [--json]",
];

type Request = (flags: Flags, method: string, path: string) => Promise<unknown>;

// Only show a structured server message for a public refusal. The shared request can fall back to raw text.
const reviewRefusals = new Map([
  [403, "forbidden"], [404, "not_found"], [409, "conflict"], [503, "unavailable"],
]);

const ref = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const fix = z.object({
  issue: z.object({ number: z.int(), title: z.string() }),
  agent: z.object({ slug: z.string() }).nullable(),
  steps: z.array(z.object({
    id: z.enum(["rule", "issue", "eval", "review", "test"]),
    state: z.enum(["waiting", "running", "done", "failed", "skipped"]),
    detail: z.string().nullable(),
  })),
  change: z.object({ id: z.string().regex(ref), title: z.string() }).nullable(),
  state: z.enum(["working", "needs_you", "live", "ended"]),
});

function statusLines({ issue, steps, change, state }: z.infer<typeof fix>, project?: string) {
  const lines = [`#${issue.number} ${issue.title}`];
  for (const step of steps) lines.push([step.state, step.id, step.detail].filter(Boolean).join("  "));
  if (change) lines.push(`${change.id}  ${change.title}`);
  const next = {
    working: "Still working.",
    needs_you: change
      ? "Waiting for your approval in the browser. Run " + commandHint(`proposals approve ${change.id}${project ? " --project " + project : ""}`)
      : "Waiting for you in LittleDB.",
    live: "The change is live.",
    ended: "The fix ended.",
  };
  return [...lines, next[state]];
}

export async function runFix(argv: string[], request: Request, writeJson: (value: unknown) => void) {
  const help = [...fixUsage.map(commandHint),
    "Describe the problem with your saved sign-in. Mark replies and start the fix in the browser.",
    "Use an issue number or ID. Status and list need read access.",
    "Check retries the eval. Review starts the review again after it broke off, was stopped or found nothing.",
    "Check and review need write access. Status, list, check and review also accept a project key. It selects its own project.",
  ].join("\n");
  const invalid = () => new CliError(help);
  const string = { type: "string", multiple: true } as const;
  const boolean = { type: "boolean", multiple: true } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      agent: string, project: string, "no-wait": boolean, json: boolean, help: boolean, verbose: boolean,
    } });
  } catch {
    throw invalid();
  }
  const { values, positionals: [action, issue, ...extra] } = parsed;
  if (values.help || action === "help") {
    process.stdout.write(help + "\n");
    return;
  }
  const agent = values.agent?.[0];
  const project = values.project?.[0];
  if (Object.values(values).some(entries => entries.length !== 1) || !action || extra.length ||
      (agent !== undefined && !NAME_PATTERN.test(agent)) ||
      (project !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project))) throw invalid();

  if (action !== "status" && action !== "list" && action !== "check" && action !== "review") {
    if (issue !== undefined || !agent || !action.trim() || action.length > 20000) throw invalid();
    return askForFix(action, agent, project, !!values["no-wait"], !!values.json, writeJson);
  }
  if (values["no-wait"] || (action === "list" ? issue !== undefined : agent || !issue || !ref.test(issue))) throw invalid();
  const flags: Flags = project ? { project } : {};
  const show = <T extends z.ZodType>(schema: T, raw: unknown, lines: (result: z.output<T>) => string[]) => {
    const result = schema.safeParse(raw);
    if (!result.success) throw new CliError("LittleDB returned an unexpected response.");
    if (values.json) return writeJson(raw);
    const text = lines(result.data).map(printable).join("\n") || "No fixes.";
    process.stdout.write(safeMessage(text) + "\n");
  };
  if (action === "list") {
    const query = agent ? "?" + new URLSearchParams({ subject: "harness:" + agent }) : "";
    return show(z.object({ fixes: z.array(fix) }), await request(flags, "GET", "/fixes" + query),
      ({ fixes }) => fixes.map(({ issue, agent, state }) => `#${issue.number} ${issue.title}  ${agent?.slug ?? "-"}  ${state}`));
  }
  const path = "/fixes/" + issue;
  try {
    if (action === "check" || action === "review") {
      const result = await request(flags, "POST", path + "/" + action);
      const message = action === "review" ? "Started the review again." : "Tried the eval on the marked replies again.";
      return show(z.object({ ok: z.literal(true) }), result,
        () => [message + " " + commandHint("fix status " + issue + (project ? " --project " + project : ""))]);
    }
    show(z.object({ fix }), await request(flags, "GET", path), result => statusLines(result.fix, project));
  } catch (error) {
    if (error instanceof ApiError) {
      if (action === "review" && (!error.hasServerMessage || !error.apiCode || reviewRefusals.get(error.status) !== error.apiCode)) {
        throw new CliError("LittleDB API returned HTTP " + error.status + ".");
      }
      if (action === "status" && error.status === 404) throw new CliError("Nobody started a fix for this issue.");
      if (action === "check" && error.status === 409) throw new CliError("LittleDB 409: The eval is already being checked.");
    }
    throw error;
  }
}
