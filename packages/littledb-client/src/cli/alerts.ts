import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, type Flags } from "./auth.js";
import { readTextArgument } from "./improvement.js";
import { commandHint } from "./messages.js";

export const alertsUsage = [
  "alerts [list] [--project <slug>] [--json]",
  "alerts add email [--project <slug>] [--json]",
  'alerts add slack <url|@file|-> --channel "#channel" [--project <slug>] [--json]',
  "alerts add webhook <url|@file|-> [--secret <@file|->] [--project <slug>] [--json]",
  "alerts set <email|slack|webhook> <alert> on|off [--project <slug>] [--json]",
  "alerts test|retry|remove <destination> [--project <slug>] [--json]",
];

type Request = (flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>;
type Write = (line: string) => void;

const PATH = "/settings?alerts=true";
/** LittleDB stops sending to a destination after this many failures in a row. */
const FAILURE_LIMIT = 5;
const channels = { email: "Email", slack: "Slack", webhook: "Webhook" } as const;
type Channel = keyof typeof channels;
const alerts: Record<string, string> = {
  waiting: "A fix waits for you",
  rolled_back: "A version was rolled back",
  model_key_failing: "A provider key stops working",
  errors_jumped: "Errors jump",
  spend_jumped: "Spend jumps or reaches a limit",
};

const failure = z.union([z.string(), z.object({ status: z.number() })]);
const destination = z.object({
  id: z.string().min(1), kind: z.enum(["email", "slack", "webhook"]), label: z.string(),
  lastSentAt: z.number().nullable(), failures: z.number(), failure: failure.nullable(),
});
const settings = z.object({
  matrix: z.object({ email: z.array(z.string()), slack: z.array(z.string()), webhook: z.array(z.string()) }),
  revision: z.number(), emailEnabled: z.boolean(), ownEmailVerified: z.boolean(), secretsAvailable: z.boolean(), destinations: z.array(destination),
});
type Settings = z.infer<typeof settings>;
type Destination = z.infer<typeof destination>;

const named = (kind: string) => kind.replaceAll("_", "-");
const isChannel = (value: string | undefined): value is Channel => value !== undefined && Object.hasOwn(channels, value);

function reason(value: z.infer<typeof failure> | null | undefined): string {
  if (value && typeof value === "object") return `it answered HTTP ${value.status}`;
  if (value === "destination") return "its access changed";
  return value === "uncertain" ? "delivery couldn't be confirmed" : "it couldn't be reached";
}

function destinationText({ id, kind, label, lastSentAt, failures, failure }: Destination): string {
  const state = failures >= FAILURE_LIMIT ? `stopped after ${FAILURE_LIMIT} failed tries, ${reason(failure)}`
    : failures ? `${failures} failed ${failures === 1 ? "try" : "tries"}, ${reason(failure)}`
      : lastSentAt === null ? "nothing sent yet" : `last sent ${new Date(lastSentAt).toISOString()}`;
  return `  ${label}  ${channels[kind]}  ${state}  ${id}`;
}

function listText(view: Settings): string {
  const kinds = Object.keys(alerts);
  const width = Math.max(...kinds.map(kind => named(kind).length)) + 2;
  const row = (name: string, cells: string[], about: string) => `${name.padEnd(width)}${cells.map(cell => cell.padEnd(9)).join("")}${about}`.trimEnd();
  return [
    row("", Object.values(channels), ""),
    ...kinds.map(kind => row(named(kind), (Object.keys(channels) as Channel[]).map(channel =>
      channel === "email" && !view.emailEnabled ? "" : view.matrix[channel].includes(kind) ? "on" : "off"), alerts[kind]!)),
    "",
    ...(view.destinations.length ? ["Where they go", ...view.destinations.map(destinationText)]
      : [`They go nowhere yet. Add a destination with ${commandHint(view.emailEnabled && view.ownEmailVerified ? "alerts add email" : 'alerts add slack <url> --channel "#channel"')}.`]),
    ...(view.emailEnabled ? [] : ["Email isn't set up on this server."]),
  ].join("\n");
}

/** A destination by its ID, or by the name `alerts list` shows when only one has it. */
function destinationOf({ destinations }: Settings, name: string): Destination {
  const byId = destinations.find(({ id }) => id === name);
  if (byId) return byId;
  const found = destinations.filter(({ label }) => label === name);
  if (found.length > 1) throw new CliError(`More than one destination is called ${name}. Use its ID from ${commandHint("alerts list")}.`);
  if (!found[0]) throw new CliError(`No destination is called ${name}. See ${commandHint("alerts list")}.`);
  return found[0];
}

export async function runAlerts(argv: string[], request: Request, write: Write) {
  const usage = `Usage: ${alertsUsage.map(line => commandHint(line)).join("\n       ")}`;
  let parsed;
  try {
    const once = { type: "string", multiple: true } as const;
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      channel: once, secret: once, project: once, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch { throw new CliError(usage); }
  const { json, help, ...texts } = parsed.values;
  if (help) return write(usage);
  const [action = "list", ...args] = parsed.positionals;
  const [first, second, third] = args;
  const given = Object.entries(texts);
  const allowed = action === "add" && first === "slack" ? ["project", "channel"] : action === "add" && first === "webhook" ? ["project", "secret"] : ["project"];
  const size = action === "list" ? 0 : action === "add" ? first === "email" ? 1 : 2 : action === "set" ? 3 : 1;
  if (args.length !== size || given.some(([name, value]) => !allowed.includes(name) || value.length !== 1 || !value[0]?.trim())) throw new CliError(usage);
  const [project, channel, secretFrom] = [texts.project, texts.channel, texts.secret].map(value => value?.[0]);
  const flags: Flags = project === undefined ? {} : { project };
  const show = (value: unknown, text: string) => write(json ? JSON.stringify(value, null, 2) : text);
  const change = (command: object) => request(flags, "PATCH", PATH, command);
  const read = async () => {
    const view = settings.safeParse(await request(flags, "GET", PATH));
    // A LittleDB from before this command answers with the project's other settings.
    if (!view.success) throw new CliError("This LittleDB can't manage alerts from the terminal yet. Use its Settings page.");
    return view.data;
  };

  if (action === "list") {
    const view = await read();
    return show(view, listText(view));
  }

  if (action === "add") {
    if (!isChannel(first)) throw new CliError(usage);
    if (first === "email") {
      await read();
      await change({ op: "add", kind: first });
      return show({ ok: true, kind: first }, "Alerts for this project now go to your email, too.");
    }
    if (first === "slack" && !channel) throw new CliError('Name the channel this Slack address posts to, for example --channel "#alerts".');
    if (second === "-" && secretFrom === "-") throw new CliError("Read only one of the address and the secret from stdin.");
    if (secretFrom !== undefined && secretFrom !== "-" && !secretFrom.startsWith("@")) throw new CliError("Give the signing secret as --secret @file or --secret -, so it stays out of your shell history.");
    const address = (await readTextArgument(second!)).trim();
    const own = secretFrom === undefined ? undefined : (await readTextArgument(secretFrom)).trim();
    const secret = first === "webhook" ? own ?? randomBytes(32).toString("hex") : undefined;
    // An address like this is a secret of its own: send it only where alerts are known to be kept.
    await read();
    await change({ op: "add", kind: first, address, ...(secret === undefined ? { channel } : { secret }) });
    return show({ ok: true, kind: first, ...(secret !== undefined && own === undefined ? { secret } : {}) }, first === "slack" ? `Alerts for this project now go to ${channel}.` : [
      "Alerts for this project now go to this webhook.",
      ...(own === undefined ? [`Signing secret: ${secret}`, "Save it now. LittleDB doesn't show it again."] : []),
    ].join("\n"));
  }

  if (action === "set") {
    const kind = second!.replaceAll("-", "_");
    if (!isChannel(first)) throw new CliError(`Use ${Object.keys(channels).join(", ")}.`);
    if (!Object.hasOwn(alerts, kind)) throw new CliError(`Use one of these alerts: ${Object.keys(alerts).map(named).join(", ")}.`);
    if (third !== "on" && third !== "off") throw new CliError(usage);
    const { matrix, revision } = await read();
    const next = { ...matrix, [first]: [...matrix[first].filter(one => one !== kind), ...(third === "on" ? [kind] : [])] };
    if (matrix[first].includes(kind) !== (third === "on")) await change({ op: "set", matrix: next, revision });
    return show({ ok: true, matrix: next }, `${channels[first]}: "${alerts[kind]}" is ${third}.`);
  }

  if (action !== "test" && action !== "retry" && action !== "remove") throw new CliError(usage);
  const { id, label } = destinationOf(await read(), first!);
  const done = z.object({ ok: z.boolean(), failure: failure.optional() }).safeParse(await change({ op: action, id }));
  if (!done.success) throw new CliError("LittleDB returned an unexpected response.");
  const result = done.data;
  if (json) write(JSON.stringify({ id, ...result }, null, 2));
  if (!result.ok) {
    if (json) process.exitCode = 1;
    else throw new CliError(`The test didn't reach ${label}: ${reason(result.failure)}.`);
  } else if (!json) {
    write(action === "test" ? `A test went to ${label}.` : action === "remove" ? `Alerts no longer go to ${label}.` : `Alerts go to ${label} again.`);
  }
}
