import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { additionId, additionName, additionQuery, type Addition, type AdditionWho } from "../additions.js";
import { connected, done, serverPolicy, serverPolicyMode, serverTest, signIn, signInStarted } from "../addition-server.js";
import { CliError, openBrowser } from "./auth.js";
import { commandHint } from "./messages.js";
import { readSecret } from "./read-secret.js";

const place = "--url <url> [--sign-in none|shared|person] [--header <name>] [--description <text>]";
export const serverUsage = [
  `additions add server <name> (${place} | --listed <name>) [--for <group>=<value> ...] [--agent <slug>] [--fixed] [--title <text>]`,
  `additions set <id> (${place} | --listed <name>) [--title <text> | --clear-title]`,
  "additions sign-in <id> [--key]",
  "additions sign-out <id> [--person <id> --for <group>=<value> ...]",
  "additions test <id>",
  "additions servers",
  "additions servers allow <name> --url <url> [--sign-in none|shared|person] [--title <text>] [--description <text>] [--scope <scope> ...] [--client-id <id> [--client-secret]]",
  "additions servers disallow <name>",
  "additions servers set [--people off|listed|any] [--admins off|listed|any]",
];

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
export const serverOptions = {
  url: string, listed: string, "sign-in": string, header: string, description: string, people: string, admins: string,
  scope: { ...string, multiple: true }, "client-id": string, "client-secret": boolean, key: boolean,
} as const;
/** What says where a server is. */
export const placeOptions = ["url", "sign-in", "header", "description", "listed"] as const;

type Values = {
  [K in keyof typeof serverOptions]?: (K extends "scope" ? string[] : K extends "key" | "client-secret" ? boolean : string) | undefined;
} & { title?: string | undefined; person?: string | undefined };
type Check = (count: number, ...allowed: string[]) => void;
type Ask = <T extends z.ZodType>(schema: T, method: string, path: string, body?: object) => Promise<z.output<T>>;
/** A command about sign-ins or the project's list. The others go with those for rules and skills. */
export type ServerCommand = {
  project: string | undefined; json: boolean | undefined;
  run(ask: Ask, print: (data: unknown, lines: string[]) => void): Promise<void>;
};

const usage = () => new CliError(`Use ${commandHint("additions --help")} for addition commands.`);
function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw usage();
  return result.data;
}

/** Where a server is, from the options of `add` and `set`. LittleDB says what is wrong with an address or a name. */
export function serverPlace(values: Values) {
  const { url, listed, header, description } = values;
  if ((url === undefined) === (listed === undefined)) throw usage();
  if (url === undefined) {
    if (placeOptions.some(name => name !== "listed" && values[name] !== undefined)) throw usage();
    return { listed: checked(additionName, listed) };
  }
  return { url, signIn: checked(signIn, values["sign-in"] ?? "none"), header, description };
}

export function connection(item: Extract<Addition, { kind: "server" }>) {
  if (item.signIn === "none") return "no sign-in";
  if (item.connected === undefined) return "each person signs in";
  return item.connected === "again" ? "sign in again" : item.connected ? "connected" : "not connected";
}

/** Waits on this computer for the person to come back from the server's own sign-in page. */
async function comeBack() {
  const path = "/" + randomUUID();
  const say = (response: ServerResponse, status: number, text: string) => {
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close" }).end(text);
  };
  let arrived: (back: { code?: string; answer(text: string): void }) => void;
  const back = new Promise<{ code?: string; answer(text: string): void }>(resolve => { arrived = resolve; });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== path) return say(response, 404, "Not found.");
    const code = url.searchParams.get("littledb_sign_in");
    arrived({ ...(code ? { code } : {}), answer: text => say(response, 200, text) });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return { returnTo: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, back, close: () => { server.close(); } };
}

async function signInThere(ask: Ask, path: string) {
  const here = await comeBack();
  let timer: NodeJS.Timeout | undefined;
  try {
    const { url, expiresAt } = await ask(signInStarted, "POST", path, { returnTo: here.returnTo });
    process.stderr.write(`Sign in here: ${url}\n`);
    openBrowser(url);
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CliError("Nobody signed in. Start again.")), Date.parse(expiresAt) - Date.now());
    });
    const { code, answer } = await Promise.race([here.back, late]);
    try {
      if (!code) throw new CliError("The sign-in was refused, or it took too long. Start again.");
      const result = await ask(connected, "POST", path + "/finish", { code });
      answer("Connected. You can close this page.");
      return result;
    } catch (error) {
      answer("This didn't work. The terminal says why.");
      throw error;
    }
  } finally {
    clearTimeout(timer);
    here.close();
  }
}

const policyPath = "/v1/additions/servers";
function policyCommand([, action, name]: string[], values: Values, check: Check): ServerCommand["run"] {
  const show = ({ people, admins, list }: z.output<typeof serverPolicy>) => [
    `People may connect: ${people}`, `Admins of a group may connect: ${admins}`,
    ...list.map(item => [item.name, item.title, item.url, item.signIn === "none" ? "no sign-in" : `sign-in ${item.signIn}`].filter(Boolean).join(" · ")),
  ];
  if (action === undefined) {
    check(1);
    return async (ask, print) => {
      const policy = await ask(serverPolicy, "GET", policyPath);
      print(policy, show(policy));
    };
  }
  if (action === "set") {
    check(2, "people", "admins");
    const { people, admins } = checked(z.object({ people: serverPolicyMode.optional(), admins: serverPolicyMode.optional() }), values);
    if (people === undefined && admins === undefined) throw usage();
    return async (ask, print) => {
      const policy = await ask(serverPolicy, "PUT", policyPath, { people, admins });
      print(policy, show(policy));
    };
  }
  const selected = checked(additionName, name);
  if (action !== "allow" && action !== "disallow") throw usage();
  if (action === "disallow") check(3);
  else check(3, "url", "sign-in", "title", "description", "scope", "client-id", "client-secret");
  const { url, title, description, scope: scopes, "client-id": client, "client-secret": withSecret } = values;
  if ((action === "allow" && url === undefined) || (withSecret && client === undefined)) throw usage();
  const kind = checked(signIn, values["sign-in"] ?? "none");
  return async (ask, print) => {
    const secret = withSecret ? await readSecret("Client secret") : undefined;
    const { list } = await ask(serverPolicy, "GET", policyPath);
    const at = list.findIndex(item => item.name === selected);
    if (action === "disallow" && at < 0) throw new CliError("This server is not in the project's list.");
    const next: object[] = action === "allow" ? [{ name: selected, title, description, url, signIn: kind, scopes, ...(client === undefined ? {} : { client: { id: client, secret } }) }] : [];
    // LittleDB keeps the secret of an app whose client ID and address stay the same.
    const policy = await ask(serverPolicy, "PUT", policyPath, { list: at < 0 ? [...list, ...next] : [...list.slice(0, at), ...next, ...list.slice(at + 1)] });
    print(policy, show(policy));
  };
}

export function serverCommand(
  args: string[], values: Values & { project?: string | undefined; json?: boolean | undefined }, who: AdditionWho, check: Check,
): ServerCommand {
  const { project, json } = values;
  if (args[0] === "servers") return { project, json, run: policyCommand(args, values, check) };
  const [action, id] = args;
  const path = `/v1/additions/${checked(additionId, id)}`;
  if (action === "sign-in") {
    check(2, "key");
    return { project, json, async run(ask, print) {
      const result = values.key ? await ask(connected, "POST", path + "/sign-in", { key: await readSecret("Key") }) : await signInThere(ask, path + "/sign-in");
      print(result, ["Connected."]);
    } };
  }
  if (action === "test") {
    check(2);
    return { project, json, async run(ask, print) {
      const result = await ask(serverTest, "POST", path + "/test", {});
      print(result, result.ok ? [`It answers, with ${result.tools.length} tools.`, ...result.tools] : [`It doesn't work: ${result.code}`]);
    } };
  }
  check(2, "person", "for");
  if (Object.keys(who).length && who.person === undefined) throw usage();
  const query = additionQuery(who);
  return { project, json, async run(ask, print) {
    print(await ask(done, "DELETE", path + "/sign-in" + (query.size ? `?${query}` : "")), ["Signed out."]);
  } };
}
