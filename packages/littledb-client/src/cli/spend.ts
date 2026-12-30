import { parseArgs } from "node:util";
import { readSpend, type Spend, type SpendRow } from "../spend.js";
import { CliError, type Flags } from "./auth.js";
import { dollars, tableCell } from "./format.js";

const EVERY_CHARGE = ["user", "agent", "model", "purpose"];

export const spendUsage = [
  "spend [--by <name,name>] [--where <name>=<value>] [--key <key>] [--per day|month] [--from <day>] [--to <day>] [--csv | --json] [--project <slug>]",
];

type Request = (flags: Flags, method: string, path: string) => Promise<unknown>;
type Write = (line: string) => void;

const usage = `Usage: littledb ${spendUsage[0]}

Splits what your hosted agents cost by the groups that your backend signs, such as org or plan, and by user, agent, model and purpose.
  littledb spend --by org --from 2026-12-01 --to 2026-12-31 --csv
  littledb spend --by org,user --where plan=pro
  littledb spend --key "org=acme&user=samuel" --per month --from 2026-01-01
Repeat --where for another name, or for another value of the same name. Days are in UTC.`;

const NONE = "(none)";

/** A line for each row: one cell for each name, then the numbers. */
function table({ from, to, by, names: known, rows, shared, ...total }: Spend, own: boolean): string[] {
  const numbers = ({ people, answers, usd, ownKeyUsd }: Omit<SpendRow, "key" | "groups">) =>
    [String(people), String(answers), dollars(usd), ...(own ? [dollars(ownKeyUsd)] : [])];
  const per = rows.some(row => row.period !== undefined);
  const names = [...(per ? ["period"] : []), ...by];
  const minute = (at: string) => at.slice(0, 16).replace("T", " ");
  const lines = [
    [...names, "people", "answers", "credits", ...(own ? ["own key"] : [])],
    ...names.length ? rows.map(row => [...(per ? [row.period ?? ""] : []), ...by.map(name => tableCell(row.groups[name] ?? NONE)), ...numbers(row)]) : [],
    [...names.map((_, index) => index ? "" : "total"), ...numbers(total)],
  ];
  const widths = lines[0]!.map((_, column) => Math.max(...lines.map(line => line[column]!.length)));
  return [
    `${minute(from)} to ${minute(to)} (UTC)`,
    ...lines.map(line => line.map((cell, column) => column < names.length ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)).join("  ").trimEnd()),
    ...(shared && (shared.usd || shared.ownKeyUsd) ? [`Tests and LittleDB's own work, in no row: ${dollars(shared.usd)}${shared.ownKeyUsd ? `, and ${dollars(shared.ownKeyUsd)} on your own key` : ""}`] : []),
    ...(by.length ? [] : [`Split it with --by ${[...known, ...EVERY_CHARGE].join(", ")}`]),
  ];
}

function csv({ by, rows }: Spend, per: boolean): string[] {
  const cell = (value: string | number | null | undefined) => {
    const text = String(value ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [
    [...(per ? ["period"] : []), ...by, "key", "people", "answers", "usd", "own_key_usd"],
    ...rows.map(row => [...(per ? [row.period] : []), ...by.map(name => row.groups[name]), row.key, row.people, row.answers, row.usd, row.ownKeyUsd]),
  ].map(line => line.map(cell).join(","));
}

/** What the project's hosted agents cost, by any combination of groups: `db.spend()` for the terminal. */
export async function runSpend(argv: string[], request: Request, out: Write): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      url: { type: "string" }, "littledb-url": { type: "string" }, project: { type: "string" }, verbose: { type: "boolean" }, help: { type: "boolean" },
      by: { type: "string" }, where: { type: "string", multiple: true }, key: { type: "string" }, per: { type: "string" }, from: { type: "string" }, to: { type: "string" },
      csv: { type: "boolean" }, json: { type: "boolean" },
    } });
  } catch { throw new CliError(usage); }
  const { positionals, tokens, values } = parsed;
  if (values.help) return out(usage);
  const options = tokens.flatMap(token => token.kind === "option" ? [token] : []);
  const single = options.filter(option => option.name !== "where").map(option => option.name);
  if (positionals.length !== 1 || new Set(single).size !== single.length || options.some(option => option.value?.trim() === "") || (values.csv && values.json)) throw new CliError(usage);
  const { by, where = [], key, per, from, to, csv: asCsv, json, verbose: _verbose, help: _help, ...flags } = values;
  if (per !== undefined && per !== "day" && per !== "month") throw new CliError("Use --per day or --per month.");
  const conditions = new Map<string, (string | null)[]>();
  for (const condition of where) {
    const equals = condition.indexOf("=");
    if (equals < 1) throw new CliError(`--where needs a name and its value, such as --where org=acme. Use --where org= for charges without an org.`);
    const name = condition.slice(0, equals);
    conditions.set(name, [...conditions.get(name) ?? [], condition.slice(equals + 1) || null]);
  }
  const spend = await readSpend(path => request(flags, "GET", path), {
    ...(by === undefined ? {} : { by }), where: Object.fromEntries(conditions), ...(key === undefined ? {} : { key }), per, from, to,
  });
  if (json) return out(JSON.stringify(spend, null, 2));
  const own = [spend, ...spend.rows].some(({ ownKeyUsd }) => ownKeyUsd > 0);
  for (const line of asCsv ? csv(spend, per !== undefined) : table(spend, own)) out(line);
}
