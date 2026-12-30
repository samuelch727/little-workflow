import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, type Flags } from "./auth.js";
import { dollars as price } from "./format.js";

export const budgetsUsage = [
  "budgets [--project <slug>] [--json]",
  "budgets --by-day [--from <day>] [--to <day>] [--project <slug>] [--json]",
  "budgets [--tests <usd|none>] [--reviews <usd|none>] [--automatic on|paused] [--project <slug>]",
];

type Request = (flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>;
type Write = (line: string) => void;

const amount = z.number().nullable();
const budgets = z.looseObject({
  resetsAt: z.string(), budgetUsd: amount, spentUsd: z.number(), automatic: z.enum(["on", "paused"]), paused: z.boolean(),
  // Absent on a server from before the tests had a budget.
  tests: z.looseObject({
    budgetUsd: amount, spentUsd: z.number(), waiting: z.number(),
    agents: z.array(z.looseObject({ name: z.string(), usd: z.number(), tests: z.number() })),
  }).optional(),
});
const limits = z.looseObject({ ownSpendPerActiveUser: amount.optional(), ownSpendDailyFloor: z.number().optional() });
const saved = z.looseObject({
  settings: z.looseObject({ limits: limits.nullish() }), defaults: z.looseObject({ limits: limits.nullish() }).optional(),
});

const days = z.object({ days: z.array(z.object({
  date: z.iso.date(), totalUsd: z.number(), calls: z.number(), inputTokens: z.number(), outputTokens: z.number(),
  reviews: z.number(), reviewGate: z.number(), judges: z.number(), themes: z.number(), guardrails: z.number(), assistant: z.number(),
})) });
const date = z.iso.date().refine(value => value < "9999-12-31").optional();

const usage = `Usage: littledb ${budgetsUsage.join("\n   or: littledb ")}`;
const money = (usd: number) => `$${usd > 0 && usd < 0.01 ? Number(usd.toPrecision(2)) : usd.toFixed(2)}`;
const spent = (usd: number, budget: number | null) => budget === null ? `${money(usd)}, no limit` : `${money(usd)} of ${money(budget)}`;

function dollars(flag: string, value: string | undefined): number | null | undefined {
  if (value === undefined) return;
  if (value === "none") return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) throw new CliError(`--${flag} needs an amount in US dollars, or none.`);
  return Number(value);
}

function show({ resetsAt, budgetUsd, spentUsd, automatic, paused, tests }: z.infer<typeof budgets>, out: Write) {
  out(`This month, until ${resetsAt.slice(0, 10)} (UTC)`);
  if (tests) {
    out(`  Tests               ${spent(tests.spentUsd, tests.budgetUsd)}${tests.waiting ? `, ${tests.waiting} waiting for room` : ""}`);
    for (const { name, usd, tests: count } of tests.agents) out(`    ${name.padEnd(18)}${money(usd)} for ${count} ${count === 1 ? "test" : "tests"}`);
  }
  out(`  Reviews and judges  ${spent(spentUsd, budgetUsd)}`);
  if (automatic === "paused") out("Automatic work is paused by a person.");
  else if (paused) out("Automatic work waits for room in the budget.");
}

/** The month's two budgets: the agents' own answers in tests, and LittleDB's reviews and judges. */
export async function runBudgets(argv: string[], request: Request, out: Write): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      url: { type: "string" }, "littledb-url": { type: "string" }, key: { type: "string" }, project: { type: "string" }, verbose: { type: "boolean" },
      help: { type: "boolean" }, json: { type: "boolean" }, tests: { type: "string" }, reviews: { type: "string" }, automatic: { type: "string" },
      "by-day": { type: "boolean" }, from: { type: "string" }, to: { type: "string" },
    } });
  } catch { throw new CliError(usage); }
  const { positionals, tokens, values } = parsed;
  if (values.help) return out(usage);
  const options = tokens.flatMap(token => token.kind === "option" ? [token] : []);
  if (positionals.length !== 1 || new Set(options.map(option => option.name)).size !== options.length || options.some(option => option.value?.trim() === "")) throw new CliError(usage);
  const { tests, reviews, automatic, "by-day": byDay, from, to, json, verbose: _verbose, help: _help, ...flags } = values;
  if (automatic !== undefined && automatic !== "on" && automatic !== "paused") throw new CliError("Use --automatic on or --automatic paused.");
  const patch = {
    ...(tests === undefined ? {} : { testsMonthUsd: dollars("tests", tests) }),
    ...(reviews === undefined ? {} : { ownSpendMonthUsd: dollars("reviews", reviews) }),
    ...(automatic === undefined ? {} : { automatic }),
  };
  if (byDay || from !== undefined || to !== undefined) {
    if (!byDay || Object.keys(patch).length || !date.safeParse(from).success || !date.safeParse(to).success || (from && to && from > to)) throw new CliError(usage);
    const params = new URLSearchParams({ byDay: "true", ...(from && { from }), ...(to && { to }) });
    const reply = days.safeParse(await request(flags, "GET", `/usage/spend?${params}`));
    if (!reply.success) throw new CliError("LittleDB returned spend that this version of the CLI can't read.");
    if (json) return out(JSON.stringify(reply.data, null, 2));
    for (const day of reply.data.days) out(`${day.date}\t${price(day.totalUsd)}\t${day.calls} calls`);
    return;
  }
  const read = async () => {
    const reply = budgets.safeParse(await request(flags, "GET", "/usage/budget"));
    if (!reply.success) throw new CliError("LittleDB returned budgets that this version of the CLI can't read.");
    return reply.data;
  };
  if (Object.keys(patch).length) {
    if (json) throw new CliError(usage);
    if (tests !== undefined && !(await read()).tests) throw new CliError("This LittleDB server has no budget for tests yet.");
    const now = saved.safeParse(await request(flags, "GET", "/settings"));
    if (!now.success) throw new CliError("LittleDB returned settings that this version of the CLI can't read.");
    const { settings, defaults } = now.data;
    // The server replaces `limits` whole, so the other limits go along.
    await request(flags, "PATCH", "/settings", { limits: {
      ...settings.limits,
      ownSpendPerActiveUser: settings.limits?.ownSpendPerActiveUser ?? defaults?.limits?.ownSpendPerActiveUser ?? null,
      ownSpendDailyFloor: settings.limits?.ownSpendDailyFloor ?? defaults?.limits?.ownSpendDailyFloor ?? 0,
      ...patch,
    } });
  }
  const month = await read();
  return json ? out(JSON.stringify(month, null, 2)) : show(month, out);
}
