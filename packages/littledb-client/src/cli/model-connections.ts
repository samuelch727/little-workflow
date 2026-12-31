import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { safeMessage } from "../network-diagnostics.js";
import { connectionSummary } from "./administration.js";
import { requestApi } from "./api.js";
import { CliError } from "./auth.js";
import { commandHint } from "./messages.js";
import { readSecret } from "./read-secret.js";

const scope = "[--org | --project <slug>]";
const usage = {
  add: `<provider> [--key-file <path>] [--location <place>] [--name <name>] [--label <text>] [--address <url>] [--region <global|china>] [--skip-test] ${scope}`,
  key: `<name> [--key-file <path>] [--location <place>] [--address <url>] [--region <global|china>] [--skip-test] ${scope}`,
  test: `<name> ${scope}`,
  models: `<name> (<model> ... | --none) ${scope}`,
  remove: `<name> ${scope}`,
};
type Action = keyof typeof usage;
const line = (action: Action) => `model-connections ${action} ${usage[action]} [--json]`;
export const modelConnectionChangeUsage = (Object.keys(usage) as Action[]).map(line);
export const changesModelConnections = (argv: string[]): boolean =>
  argv[0] === "model-connections" && argv[1] !== undefined && Object.hasOwn(usage, argv[1]);

/** Whoever saves a provider decides where every prompt goes, so a terminal sign-in can't. */
const WHO = "Use a management key with manage scope in LITTLEDB_MANAGEMENT_KEY, or open Settings, Model providers in the browser.";
type Connection = { url: string; key: string; project?: string | undefined };
const connectionName = /^[a-z0-9-]{2,32}$/;
const outcome = z.object({ ok: z.boolean(), models: z.number().optional(), error: z.string().optional() });
const saved = z.object({ connection: connectionSummary, test: outcome.optional() });

const text = { type: "string" } as const, flag = { type: "boolean" } as const;
const options = {
  project: text, org: flag, json: flag, verbose: flag, help: flag, "key-file": text, location: text, name: text, label: text,
  address: text, region: text, "skip-test": flag, none: flag,
};
const keyFlags = ["key-file", "location", "address", "region", "skip-test"];
const own: Record<Action, readonly string[]> = { add: [...keyFlags, "name", "label"], key: keyFlags, test: [], models: ["none"], remove: [] };

function parse(action: Action, argv: string[]) {
  const invalid = () => new CliError(`Usage: ${commandHint(line(action))}`);
  let parsed;
  try { parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options }); } catch { throw invalid(); }
  const { values, positionals: [target, ...models], tokens } = parsed;
  if (values.help) return undefined;
  const flags = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
  if (!target || !connectionName.test(target) || new Set(flags).size !== flags.length || values.org && values.project ||
      flags.some(name => !["project", "org", "json", "verbose", ...own[action]].includes(name)) ||
      Object.values(values).some(value => value === "") || !["global", "china", undefined].includes(values.region) ||
      (action === "models" ? !models.length !== !!values.none : models.length > 0)) throw invalid();
  return { ...values, target, models };
}

/** The provider's key. It never stands in the command, where the shell's history would keep it. */
async function providerKey(file: string | undefined, vertex: boolean): Promise<string> {
  if (vertex && !file && process.stdin.isTTY) throw new CliError("Google Vertex AI takes a service account's JSON key. Name its file with --key-file <path>.");
  const value = file
    ? await readFile(file, "utf8").catch(() => { throw new CliError("Could not read the --key-file file."); })
    : await readSecret("Provider key");
  if (!value.trim()) throw new CliError("The provider key is empty.");
  return value.trim();
}

/** Add, change, test and remove the providers that LittleDB calls models with, as the Model providers page does. */
export async function runModelConnections(argv: string[], connect: (scope: { org: boolean; project?: string | undefined }) => Promise<Connection>, print: (line: string) => void) {
  const action = argv[0] as Action, args = parse(action, argv.slice(1));
  if (!args) return print(`Usage: ${commandHint(line(action))}`);
  const connection = await connect({ org: !!args.org, project: args.project });
  const root = args.org ? "/api/org/model-connections" : "/v1/model-connections";
  const secrets = [connection.key];
  async function call<T extends z.ZodType>(method: string, path: string, schema: T, body?: unknown): Promise<z.infer<T>> {
    const raw = await requestApi(connection, method, new URL(root + path, connection.url), body === undefined ? undefined : JSON.stringify(body), {
      // LittleDB says in words what the provider refused, and never repeats the key.
      publicProblem: (_status, problem) => {
        const found = z.object({ error: z.object({ code: z.string().regex(/^[a-z_]{1,64}$/), message: z.string().max(1000) }) }).safeParse(problem);
        if (!found.success) return undefined;
        const { code, message } = found.data.error;
        return { code, message: safeMessage(code === "forbidden" ? `${message} ${WHO}` : message, secrets) };
      },
    });
    const parsed = schema.safeParse(raw === undefined ? null : JSON.parse(raw));
    if (!parsed.success || secrets.some(secret => JSON.stringify(parsed.data ?? null).includes(secret))) throw new CliError("LittleDB returned an invalid response.");
    return parsed.data;
  }
  const show = (data: unknown, lines: string[]) => print(args.json ? JSON.stringify(data) : lines.join("\n"));
  const tested = (test: z.infer<typeof outcome> | undefined) => !test || args["skip-test"] ? "Not tested yet."
    : test.ok ? `The key works${test.models === undefined ? "" : ` and reaches ${test.models} model${test.models === 1 ? "" : "s"}`}.`
      : `The test failed: ${safeMessage(test.error ?? "no reason given", secrets)}`;
  const flags = args.org ? " --org" : args.project ? ` --project ${args.project}` : "";

  const keyed = async (vertex: boolean) => {
    const apiKey = await providerKey(args["key-file"], vertex);
    secrets.push(apiKey);
    return {
      apiKey, ...(args.location ? { location: args.location } : {}), ...(args.address ? { baseUrl: args.address } : {}),
      ...(args.region ? { region: args.region } : {}), ...(args["skip-test"] ? { skipTest: true } : {}),
    };
  };
  if (action === "add") {
    const data = await call("POST", "", saved, { provider: args.target, level: args.org ? "org" : "project", ...await keyed(args.target === "vertex"),
      ...(args.name ? { name: args.name } : {}), ...(args.label ? { label: args.label } : {}) });
    return show(data, [`Added ${data.connection.name}. ${tested(data.test)}`,
      `Choose its models: ${commandHint(`model-connections models ${data.connection.name} <model> ...${flags}`)}`]);
  }

  const { connections } = await call("GET", "", z.object({ connections: z.array(connectionSummary) }));
  const named = connections.filter(item => item.name === args.target);
  const row = named.find(item => item.level === (args.org ? "org" : "project"));
  if (!row) throw new CliError(named.length ? `${args.target} belongs to the whole organization. Add --org to change it for every project.`
    : `No provider is called ${args.target} here. See ${commandHint(`model-connections list${flags}`)}.`);
  const path = `/${encodeURIComponent(row.id)}`;
  if (action === "key") {
    const data = await call("PATCH", path, saved, await keyed(row.provider === "vertex"));
    return show(data, [`Changed ${row.name}. ${tested(data.test)}`]);
  }
  if (action === "test") {
    const data = await call("POST", `${path}/test`, outcome);
    if (!data.ok) process.exitCode = 1;
    return show(data, [tested(data)]);
  }
  if (action === "models") {
    const data = await call("PUT", `${path}/models`, saved, { models: args.models });
    const { enabled } = data.connection.models;
    return show(data, enabled.length ? [`${row.name} offers:`, ...enabled.map(model => `  ${row.name}/${model}`),
      `Let agents use one: ${commandHint(`models add ${row.name}/${enabled[0]} --own-key`)}`] : [`${row.name} offers no models now.`]);
  }
  await call("DELETE", path, z.null());
  return show({ removed: row.id }, [`Removed ${row.name}.`]);
}
