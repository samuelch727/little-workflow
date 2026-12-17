import { CliError } from "./auth.js";
import { dollars, tableCell as cell } from "./format.js";

const commands = {
  definitions: ["outcomes [--json]", "Show the project's outcome definitions."],
  define: [
    "outcomes define <name> --type success|number|amount --mature-after <time> --missing zero|unknown [--better higher|lower] [--currency <CCC>]",
    "Add or replace one definition. Use hours or an h/d suffix for --mature-after (72, 72h, 3d, 0.5h).",
  ],
  remove: ["outcomes remove <name>", "Remove the named definition."],
  add: [
    "outcomes add <session> <name> [--value <n>] [--label <text>] [--amount <n> --currency <CCC>] [--at <time>] [--provisional] [--id <id>] [--revision <n>] [--json]",
    "Record an outcome. Supply --value or --label. Use an RFC 3339 timestamp for --at.",
  ],
  list: [
    "outcomes list [--session <id>] [--name <name>] [--since <time>] [--until <time>] [--limit <n>] [--cursor <cursor>] [--json]",
    "List outcomes newest first. For --since and --until, use an RFC 3339 timestamp or an age such as 24h or 7d.",
  ],
  stats: [
    "outcomes stats <agent> [--days <n>] [--json]",
    "Show session and outcome costs by version. Use an agent slug or public subject ID and a positive whole number for --days.",
  ],
  withdraw: [
    "outcomes withdraw <session> <outcome-id> [--revision <n>]",
    "Withdraw the outcome from the named session.",
  ],
} as const;
type Action = keyof typeof commands;
type Flags = Record<string, string>;
type Request = <T>(flags: Flags, method: string, path: string, body?: unknown, options?: { errorDetails?: boolean }) => Promise<T>;
type Output = (line: string) => void;
type Definition = {
  type: "success" | "number" | "amount";
  matureAfterHours: number;
  missing: "zero" | "unknown";
  better?: "higher" | "lower";
  currency?: string;
};
type SettingsView = { settings: { outcomes?: Record<string, Definition> | null } | null };
type OutcomePage = {
  outcomes: {
    sessionKey: string;
    name: string;
    occurredAt: string;
    value?: number | null;
    label?: string | null;
    amount?: number | null;
    currency?: string | null;
    final: boolean;
    matched: boolean;
  }[];
  nextCursor: string | null;
};
type OutcomeStatsRow = {
  id: string;
  matured: number;
  counted: number;
  reported: number;
  imputed: number;
  unknown: number;
  mean: number | null;
  cost_usd: number;
  cost_per_session_usd: number | null;
  successes?: number;
  cost_per_success_usd?: number | null;
  total?: number;
  currency?: string;
  net_usd?: number | null;
};
type OutcomeStats = {
  subject: string;
  since: string;
  until: string;
  mixed_sessions: number;
  versions: { id: string; number: number; sessions: number; cost_usd: number }[];
  outcomes: { name: string; definition: Definition; versions: OutcomeStatsRow[] }[];
};

export const outcomesUsage = Object.values(commands).map(([usage]) => usage);
const definitionWarning = "Define and remove read and replace the project's definitions. Concurrent edits can overwrite each other.";
const noDefinitions = "No outcome definitions. Use littledb outcomes define to add one.";

export function outcomesHelp(action?: string): string {
  if (action && action !== "definitions" && Object.hasOwn(commands, action)) {
    const [usage, description] = commands[action as Action];
    return [
      `Usage: littledb ${usage} [--project <slug>]`,
      description,
      ...(action === "define" || action === "remove" ? [definitionWarning] : []),
    ].join("\n");
  }
  return [
    "Usage:",
    ...outcomesUsage.map((usage) => `  littledb ${usage}`),
    "Use --project <slug> to select the project with a management key or verify a project key's scope.",
    "Use --help after a subcommand for its options.",
    definitionWarning,
  ].join("\n");
}

function checkFlags(flags: Flags, missingValues: ReadonlySet<string>, allowed: readonly string[], usage?: string) {
  for (const flag of Object.keys(flags)) {
    if (!["url", "key", "project", "littledb-url", ...allowed].includes(flag)) {
      const help = usage === undefined ? " See littledb outcomes --help." : `\n${usage}`;
      throw new CliError(`Unknown outcomes flag --${flag}.${help}`);
    }
    if (missingValues.has(flag)) throw new CliError(`--${flag} needs a value.`);
  }
  if (flags.project !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(flags.project)) {
    throw new CliError("--project needs a valid project slug.");
  }
  for (const flag of ["url", "key", "littledb-url"]) {
    if (flags[flag]?.trim() === "") throw new CliError(`--${flag} needs a value.`);
  }
}

function booleanFlag(flags: Flags, flag: string): boolean {
  const value = flags[flag];
  if (value === undefined) return false;
  if (value !== "true") throw new CliError(`--${flag} takes no value.`);
  return true;
}

function choice<const T extends string>(flag: string, value: string | undefined, choices: readonly T[]): T {
  const match = choices.find((option) => option === value);
  if (!match) throw new CliError(`--${flag} needs ${choices.join(", ")}.`);
  return match;
}

const durationPattern = /^(\d+(?:\.\d+)?)([hd])?$/;
function hours(value: string | undefined, requireUnit: boolean): number | undefined {
  const match = value?.match(durationPattern);
  if (!match || (requireUnit && !match[2])) return undefined;
  const result = Number(match[1]) * (match[2] === "d" ? 24 : 1);
  return Number.isFinite(result) && result > 0 ? result : undefined;
}

function definitionHours(value: string | undefined): number {
  const result = hours(value, false);
  if (result === undefined) {
    throw new CliError("--mature-after needs positive hours or days, such as 72, 72h, 3d or 0.5h.");
  }
  return result;
}

const timestampPattern = /^(\d{4}-\d{2}-\d{2})[Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
function timestamp(flag: string, value: string, now?: number): string {
  const date = value.match(timestampPattern)?.[1];
  if (date && Number.isFinite(Date.parse(value))) {
    // Date.parse rolls invalid calendar days into the following month.
    const calendarDay = new Date(`${date}T00:00:00Z`);
    if (Number.isFinite(calendarDay.getTime()) && calendarDay.toISOString().startsWith(date)) {
      return value.replace("t", "T").replace("z", "Z");
    }
  }
  if (now !== undefined) {
    const age = hours(value, true);
    if (age !== undefined) {
      const instant = new Date(now - age * 3_600_000);
      if (Number.isFinite(instant.getTime()) && instant.getUTCFullYear() >= 0) return instant.toISOString();
    }
  }
  const ages = now === undefined ? "" : " or an age such as 24h or 7d";
  throw new CliError(`--${flag} needs an RFC 3339 timestamp${ages}.`);
}

function numberFlag(value: string, flag: string): number {
  const result = Number(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(result)) {
    throw new CliError(`--${flag} needs a finite number.`);
  }
  return result;
}

function integerFlag(value: string, flag: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? "a nonnegative safe integer" : `an integer from ${min} to ${max}`;
    throw new CliError(`--${flag} needs ${range}.`);
  }
  return number;
}

function currencyCode(value: string): string {
  if (!/^[A-Z]{3}$/.test(value)) throw new CliError("--currency needs three uppercase letters, such as USD.");
  return value;
}

function name(value: string, field: string): string {
  if (!value || value.length > 200) {
    throw new CliError(`${field} needs 1 to 200 characters.`);
  }
  return value;
}

function pathId(value: string, field: string): string {
  if (value === "." || value === "..") throw new CliError(`${field} needs an ID other than "." or "..".`);
  name(value, field);
  try {
    return encodeURIComponent(value);
  } catch {
    throw new CliError(`${field} needs well-formed Unicode.`);
  }
}

function parseDefinition(flags: Flags): Definition {
  const type = choice("type", flags.type, ["success", "number", "amount"]);
  const matureAfterHours = definitionHours(flags["mature-after"]);
  const missing = choice("missing", flags.missing, ["zero", "unknown"]);
  if (type === "amount" && flags.currency === undefined) throw new CliError("--type amount needs --currency.");
  if (type !== "amount" && flags.currency !== undefined) throw new CliError("--currency requires --type amount.");
  return {
    type, matureAfterHours, missing,
    ...(flags.better === undefined ? {} : { better: choice("better", flags.better, ["higher", "lower"]) }),
    ...(flags.currency === undefined ? {} : { currency: currencyCode(flags.currency) }),
  };
}

function addBody(outcomeName: string, flags: Flags) {
  if (flags.value === undefined && flags.label === undefined) throw new CliError("Use --value or --label to add an outcome.");
  if (flags.amount !== undefined && flags.currency === undefined) throw new CliError("--amount needs --currency.");
  if (flags.label !== undefined && flags.label.length > 200) throw new CliError("--label can have at most 200 characters.");
  return {
    name: name(outcomeName, "Outcome name"),
    ...(flags.value === undefined ? {} : { value: numberFlag(flags.value, "value") }),
    ...(flags.label === undefined ? {} : { label: flags.label }),
    ...(flags.amount === undefined ? {} : { amount: numberFlag(flags.amount, "amount") }),
    ...(flags.currency === undefined ? {} : { currency: currencyCode(flags.currency) }),
    ...(flags.at === undefined ? {} : { occurredAt: timestamp("at", flags.at) }),
    ...(booleanFlag(flags, "provisional") ? { final: false } : {}),
    ...(flags.id === undefined ? {} : { id: name(flags.id, "--id") }),
    ...(flags.revision === undefined ? {} : { revision: integerFlag(flags.revision, "revision", 0) }),
  };
}

function definitionsOf(view: SettingsView): Record<string, Definition> {
  if (!view || typeof view !== "object" || !Object.hasOwn(view, "settings") ||
      (view.settings !== null && (typeof view.settings !== "object" || Array.isArray(view.settings)))) {
    throw new CliError("LittleDB did not return project settings.");
  }
  const definitions = view.settings?.outcomes;
  if (definitions != null && (typeof definitions !== "object" || Array.isArray(definitions))) {
    throw new CliError("LittleDB returned an invalid outcome definitions record.");
  }
  return definitions ?? {};
}

function definitionsTable(definitions: Record<string, Definition>, out: Output) {
  const entries = Object.entries(definitions).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return out(noDefinitions);
  out("NAME\tTYPE\tMATURE AFTER\tMISSING\tBETTER\tCURRENCY");
  for (const [outcomeName, { type, matureAfterHours, missing, better, currency }] of entries) {
    out([outcomeName, type, `${matureAfterHours}h`, missing, better ?? "higher", currency].map(cell).join("\t"));
  }
}

function listQuery(flags: Flags) {
  const query = new URLSearchParams();
  const now = Date.now();
  if (flags.session !== undefined) query.set("session", name(flags.session, "--session"));
  if (flags.name !== undefined) query.set("name", name(flags.name, "--name"));
  const since = flags.since === undefined ? undefined : timestamp("since", flags.since, now);
  const until = flags.until === undefined ? undefined : timestamp("until", flags.until, now);
  if (since !== undefined && until !== undefined && Date.parse(since) > Date.parse(until)) {
    throw new CliError("--since must be at or before --until.");
  }
  if (since !== undefined) query.set("since", since);
  if (until !== undefined) query.set("until", until);
  if (flags.limit !== undefined) query.set("limit", String(integerFlag(flags.limit, "limit", 1, 200)));
  if (flags.cursor !== undefined) {
    if (!flags.cursor.trim()) throw new CliError("--cursor needs a value.");
    query.set("cursor", flags.cursor);
  }
  return query.size ? `?${query}` : "";
}

function outcomesTable(page: OutcomePage, out: Output) {
  if (page.outcomes.length === 0) out("No outcomes found.");
  else {
    out("WHEN\tSESSION\tNAME\tVALUE OR LABEL\tAMOUNT\tFINAL\tMATCH");
    for (const { occurredAt, sessionKey, name, value, label, amount, currency, final, matched } of page.outcomes) {
      out([
        occurredAt, sessionKey, name, value ?? label,
        amount == null ? null : [amount, currency].filter((part) => part != null).join(" "),
        final ? "yes" : "no", matched === false ? "unmatched" : "",
      ].map(cell).join("\t"));
    }
  }
  if (page.nextCursor) {
    const cursor = "'" + page.nextCursor.replaceAll("'", "'\\''") + "'";
    out(`More outcomes. Continue with --cursor ${cursor} and the same filters.`);
  }
}

function statsQuery(subject: string, days: string | undefined) {
  const query = new URLSearchParams({ subject });
  if (days !== undefined) {
    if (!/^0*[1-9][0-9]*$/.test(days)) throw new CliError("--days needs a positive whole number.");
    query.set("days", days);
  }
  return query;
}

const meanFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4, useGrouping: false });
const dollarCell = (value: number | null | undefined) => value == null ? null : dollars(value);

function statsTable(stats: OutcomeStats | null, out: Output) {
  if (!Array.isArray(stats?.versions) || !Array.isArray(stats.outcomes)) {
    throw new CliError("LittleDB did not return outcome statistics.");
  }
  const window = `${cell(stats.subject)} from ${cell(stats.since)} to ${cell(stats.until)}`;
  if (stats.versions.length === 0) return out(`No versions ran for ${window}.`);

  out(`Outcome statistics for ${window}`);
  out("VERSION\tSESSIONS\tCOST");
  const versionLabels = new Map(stats.versions.map(({ id, number }) => [id, `v${number}`]));
  for (const { id, sessions, cost_usd } of stats.versions) {
    out([versionLabels.get(id), sessions, dollarCell(cost_usd)].map(cell).join("\t"));
  }
  if (stats.mixed_sessions > 0) {
    out(`Sessions that used more than one version and are counted under none: ${cell(stats.mixed_sessions)}.`);
  }
  if (stats.outcomes.length === 0) return out(noDefinitions);

  for (const { name, definition, versions } of stats.outcomes) {
    const { type, matureAfterHours, missing, better, currency } = definition;
    const metadata = [type, `matures after ${matureAfterHours}h`, `missing: ${missing}`];
    if (better === "lower") metadata.push("lower is better");
    if (currency !== undefined) metadata.push(currency);
    out(`${cell(name)} (${metadata.map(cell).join(", ")})`);

    const showNet = type === "amount" && versions.some(({ net_usd }) => net_usd !== undefined);
    const columns = ["VERSION", "MATURED", "COUNTED", "REPORTED", "IMPUTED", "UNKNOWN", "MEAN", "COST", "PER SESSION"];
    if (type === "success") columns.push("SUCCESSES", "PER SUCCESS");
    if (type === "amount") columns.push("TOTAL");
    if (showNet) columns.push("NET");
    out(columns.join("\t"));

    for (const row of versions) {
      const mean = row.mean == null ? null : type === "success"
        ? `${(row.mean * 100).toFixed(1)}%` : meanFormat.format(row.mean);
      const cells = [
        versionLabels.get(row.id), row.matured, row.counted, row.reported, row.imputed, row.unknown,
        mean, dollarCell(row.cost_usd), dollarCell(row.cost_per_session_usd),
      ];
      if (type === "success") cells.push(row.successes, dollarCell(row.cost_per_success_usd));
      if (type === "amount") {
        const total = row.total == null ? null : row.currency === "USD" ? dollars(row.total) : row.total;
        cells.push(total == null ? null : `${total} ${row.currency}`);
      }
      if (showNet) cells.push(dollarCell(row.net_usd));
      out(cells.map(cell).join("\t"));
    }
  }
  out("Outcome costs cover counted sessions, including sessions counted as zero. Cost per success includes the cost of failures.");
}

const options = { errorDetails: true };

export async function runOutcomes(
  args: string[], flags: Flags, missingValues: ReadonlySet<string>, api: Request, out: Output, writeJson: (value: unknown) => void,
): Promise<void> {
  const [action, first, second] = args;
  switch (action) {
    case undefined: {
      checkFlags(flags, missingValues, ["json"]);
      const json = booleanFlag(flags, "json");
      const view = await api<SettingsView>(flags, "GET", "/settings", undefined, options);
      if (json) writeJson(view);
      else definitionsTable(definitionsOf(view), out);
      return;
    }
    case "define":
    case "remove": {
      const defining = action === "define";
      checkFlags(flags, missingValues, defining ? ["type", "mature-after", "missing", "better", "currency"] : []);
      if (args.length !== 2 || !first) throw new CliError(outcomesHelp(action));
      const key = name(first, "Outcome name");
      if (key !== key.trim()) throw new CliError("Remove surrounding whitespace from the outcome name.");
      const definition = defining ? parseDefinition(flags) : undefined;
      const view = await api<SettingsView>(flags, "GET", "/settings", undefined, options);
      const current = definitionsOf(view);
      if (!defining && !Object.hasOwn(current, key)) {
        const names = Object.keys(current).sort();
        throw new CliError(`No outcome definition named ${cell(key)}. Existing definitions: ${names.map(cell).join(", ") || "none"}.`);
      }
      const outcomes = definition === undefined
        ? Object.fromEntries(Object.entries(current).filter(([name]) => name !== key))
        : { ...current, [key]: definition };
      await api(flags, "PATCH", "/settings", { outcomes }, options);
      return out(defining ? `Saved outcome definition ${cell(key)}.` : `Removed outcome definition ${cell(key)}.`);
    }
    case "add": {
      checkFlags(flags, missingValues, ["value", "label", "amount", "currency", "at", "provisional", "id", "revision", "json"]);
      if (args.length !== 3 || !first || !second) throw new CliError(outcomesHelp(action));
      const session = pathId(first, "Session");
      const json = booleanFlag(flags, "json");
      const receipt = await api<{ id: string; stale?: boolean }>(flags, "POST", `/sessions/${session}/outcomes`, addBody(second, flags), options);
      if (json) return writeJson(receipt);
      if (typeof receipt?.id !== "string") throw new CliError("LittleDB did not return an outcome ID.");
      return out(`${cell(receipt.id)} ${receipt.stale ? "stale" : "stored"}`);
    }
    case "list": {
      checkFlags(flags, missingValues, ["session", "name", "since", "until", "limit", "cursor", "json"]);
      if (args.length !== 1) throw new CliError(outcomesHelp(action));
      const json = booleanFlag(flags, "json");
      const page = await api<OutcomePage>(flags, "GET", `/outcomes${listQuery(flags)}`, undefined, options);
      return json ? writeJson(page) : outcomesTable(page, out);
    }
    case "stats": {
      const usage = outcomesHelp(action);
      if (args.length !== 2 || !first) throw new CliError(usage);
      const query = statsQuery(first, flags.days);
      checkFlags(flags, missingValues, ["days", "json"], usage);
      const json = booleanFlag(flags, "json");
      const stats = await api<OutcomeStats | null>(flags, "GET", `/stats/outcomes?${query}`, undefined, options);
      return json ? writeJson(stats) : statsTable(stats, out);
    }
    case "withdraw": {
      checkFlags(flags, missingValues, ["revision"]);
      if (args.length !== 3 || !first || !second) throw new CliError(outcomesHelp(action));
      const session = pathId(first, "Session");
      const id = pathId(second, "Outcome ID");
      const query = flags.revision === undefined ? "" : `?revision=${integerFlag(flags.revision, "revision", 0)}`;
      const receipt = await api<{ removed: number; stale?: boolean }>(flags, "DELETE", `/sessions/${session}/outcomes/${id}${query}`, undefined, options);
      if (receipt?.removed !== 1 && receipt?.stale !== true) throw new CliError("LittleDB did not confirm withdrawal.");
      return out(`${cell(second)} ${receipt.stale ? "stale" : "withdrawn"}`);
    }
    default:
      throw new CliError(outcomesHelp());
  }
}
