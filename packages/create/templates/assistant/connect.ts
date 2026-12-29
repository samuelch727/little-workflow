import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { signUserToken } from "@little-stack/littledb/agents/server";
import { company } from "./lib/brand.ts";

// `npm run connect` puts the assistant into LittleDB and writes how to reach it to `.env.local`.
// It uses the same commands as the README, and it is safe to run again: what is there already stays.
// `npm run deploy` puts your changes to the assistant into LittleDB.

const agent = "assistant";
const settingsFile = ".env.local";
const port = process.env.PORT ?? "3000";
const cli = "node_modules/@little-stack/littledb/dist/cli.js";

class Problem extends Error {}

/** The person's own sign-in does all of this, also in a terminal that holds a key for something else. */
function signedIn() {
  const env = { ...process.env };
  for (const name of ["LITTLEDB_SESSION_TOKEN", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY"]) delete env[name];
  return env;
}

/** Runs a LittleDB command and gives back what it printed. Its errors never hold a secret. A secret goes in as `input`. */
function littledb(args: string[], { input = "", env = {} }: { input?: string; env?: Record<string, string> } = {}) {
  return new Promise<string>((done, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...signedIn(), ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", problem = "";
    child.stdin.on("error", () => {}); // It ended without reading.
    child.stdin.end(input);
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { problem += chunk; });
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(out.trim()) : fail(new Problem(problem.trim() || `littledb ${args[0]} failed.`)));
  });
}

/** Shows the command's own words, for a sign-in that waits for the browser. */
function show(args: string[]) {
  return new Promise<void>((done, fail) => {
    spawn(process.execPath, [cli, ...args], { env: signedIn(), stdio: "inherit" }).on("close", code => code === 0 ? done() : fail(new Problem("The sign-in did not finish. Run this again.")));
  });
}

async function step<T>(name: string, work: () => Promise<T>) {
  process.stdout.write(`  ${name}… `);
  const began = Date.now();
  try {
    const result = await work();
    console.log(`${Math.ceil((Date.now() - began) / 1000)} s`);
    return result;
  } catch (error) {
    console.log("");
    throw error;
  }
}

async function ask(question: string, hidden = false) {
  let quiet = false;
  const output = new Writable({ write(chunk, _encoding, next) { if (!quiet) process.stdout.write(chunk); next(); } });
  const lines = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const answer = lines.question(question);
    quiet = hidden;
    return (await answer).trim();
  } finally {
    lines.close();
    if (hidden) console.log("");
  }
}

/** The project is called like this folder, so two copies of the app don't share one. */
const project = process.env.LITTLEDB_PROJECT ?? (basename(process.cwd()).toLowerCase().replace(/[^a-z\d]+/gu, "-").replace(/^-+|-+$/gu, "") || "team-assistant");
const here = ["--project", project];

async function signIn() {
  const who = await littledb(["whoami"]).catch(() => "");
  if (!who) {
    console.log("Sign in to LittleDB. An owner or admin of the organization approves it in the browser.\nNo LittleDB account? Press Ctrl+C and run npm run dev, which needs none.");
    await show(["login"]);
  }
  const [address = "", place = ""] = (who || await littledb(["whoami"])).split("\n");
  return { address: new URL(address).origin, organization: place.split(" / ")[0], already: Boolean(who) };
}

async function ownProject({ organization, already }: Awaited<ReturnType<typeof signIn>>) {
  const { projects } = JSON.parse(await littledb(["projects", "list", "--json"])) as { projects: { slug: string }[] };
  if (projects.some(({ slug }) => slug === project)) return;
  if (already && process.stdin.isTTY) {
    await ask(`This terminal is signed in to ${organization}. Press Enter to make the project ${project} there. For another\norganization, press Ctrl+C, run npx littledb login, and start again. `);
  }
  await step(`Make the project ${project}`, () => littledb(["projects", "create", `${company} assistant`, "--slug", project]));
}

/** Deploys the assistant as it is in this folder. LittleDB connects only to the MCP servers it sees now, so it has to know the app's address. */
const upload = (address?: string) => littledb(["deploy", "agents/assistant", "--branch", "dev", ...here], { env: address ? { APP_URL: address } : {} });
const goLive = () => littledb(["promote", agent, "dev", ...here]);

/** Deploys the assistant the first time, and again when LittleDB has a new address for this computer. Your later changes wait for `npm run deploy`. */
async function deployed() {
  // An earlier run may have stopped between the two commands, so only a version that people reach counts.
  const live = /\[serving: [^\]]*\bmain\b/u.test(await littledb(["versions", agent, ...here]).catch(() => ""));
  if (!live) await step("Deploy the assistant", () => upload(setting("APP_URL"))); // LittleDB has an address only for an assistant it knows.
  const again = passesOn(setting("APP_URL")) && await reachable();
  if (!live && !again) await goLive();
  // Every helper is a turn of the person who asked. LittleDB starts with ten a minute.
  if (!live) await littledb(["settings", "set", agent, "--limits", JSON.stringify({ turnsPerUserPerMinute: 60 }), ...here]);
}

/** Lets the assistant call this app, and says whether a new version went live for that. Without it the assistant has only its own tools. */
async function reachable() {
  const address = await addressHere().catch((error: Error) => console.log(`  ${cannotCall} ${error.message}`));
  if (!address || address === setting("APP_URL")) return false;
  await step("Give it this app's address", async () => {
    const secret = setting("APP_TOOL_SECRET") ?? randomBytes(32).toString("base64url");
    await upload(address);
    await littledb(["secrets", "set", agent, "APP_URL", ...here], { input: address });
    await littledb(["secrets", "set", agent, "APP_TOOL_SECRET", ...here], { input: secret });
    await goLive();
    // A reminder or a watch starts with no page open, so LittleDB asks the app for the person's key.
    await littledb(["settings", "set", agent, "--params-refresh-url", `${address}/api/agent-params`, ...here]);
    save({ APP_URL: address, APP_TOOL_SECRET: secret });
  });
  return true;
}
export const cannotCall = "The assistant can't call this app, so it goes without the calendar and the app's MCP server.";

/** The routes of this app that LittleDB can call while the app runs here. Nothing else of this computer can be reached. */
const routes = ["/api/mcp", "/api/tools", "/api/agent-params", "/api/assistant-acted"];
const listen = ["listen", "--agent", agent, "--branch", "main", ...routes.flatMap(route => ["--path", route]), ...here];

/** LittleDB's address for this computer. It stays the same until you sign in again. */
export const addressHere = () => littledb([...listen, "--print-address"]);
/** Passes LittleDB's calls on to this app, until it is stopped. It shows each call. */
export const passOn = () => spawn(process.execPath, [cli, ...listen, "--forward", `http://127.0.0.1:${port}`], { env: signedIn(), stdio: ["ignore", "inherit", "inherit"] });
/** An app with an address of its own needs none of this. */
export const passesOn = (address: string | undefined) => !address || /\/listen\/lst_\w+$/u.test(address);

type Layers = { layers: { id: string }[] };
async function memory() {
  const attached = await littledb(["memory", "layers", "--agent", agent, ...here])
    .then(text => (JSON.parse(text) as { layers: string[] }).layers, () => []); // It fails before the first message.
  if (attached.length) return;
  // LittleDB starts to track the assistant with its first message. It also shows that its model answers.
  await step("Say hello to it", async () => {
    const url = await littledb(["url", agent, ...here]);
    const user = await signUserToken(await littledb(["user-secret", agent, ...here]), { user: "setup", connection: basename(url) });
    // A new conversation each time, because a conversation keeps the model it began with, also one that didn't answer.
    const chat = littleAgent(url, { user }).chat({ id: `hello-${Date.now()}` });
    await chat.send("Hello");
    if (chat.error !== undefined) throw new Problem(`The assistant is deployed, but it did not answer: ${chat.error}`);
  });
  await step("Give it a memory: personal, team and company", async () => {
    const { layers } = JSON.parse(await littledb(["memory", "layers", "starter", ...here])) as Layers;
    for (const { id } of layers) {
      await littledb(["memory", "layer", "publish", id, ...here]);
      await littledb(["memory", "layer", "attach", id, "--agent", agent, ...here]);
    }
  });
}

/** Sets these lines in `.env.local` and leaves the others alone. */
function save(values: Record<string, string>) {
  const lines = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8").trimEnd().split("\n") : [];
  for (const [name, value] of Object.entries(values)) {
    const at = lines.findIndex(line => line.startsWith(`${name}=`));
    if (at < 0) lines.push(`${name}=${value}`);
    else lines[at] = `${name}=${value}`;
  }
  writeFileSync(settingsFile, `${lines.join("\n").trimStart()}\n`, { mode: 0o600 });
}

function setting(name: string) {
  if (!existsSync(settingsFile)) return undefined;
  return new RegExp(`^${name}=(\\S+)`, "mu").exec(readFileSync(settingsFile, "utf8"))?.[1];
}

export const connected = () => Boolean(setting("NEXT_PUBLIC_AGENT_URL"));

/** The Memory page and the thumbs need a key that only a person can make, because it opens everyone's notes. */
async function key(address: string) {
  if (setting("LITTLEDB_API_KEY") || !process.stdin.isTTY) return;
  console.log(`
One more thing, for the Memory page and the thumbs under an answer. Open ${address}, choose the project
${project}, then Settings, API keys. Make a key with Memory and Feedback ticked and paste it here.
It stays hidden, and only this app's server uses it. Press Enter to do it later with npm run connect.`);
  const pasted = await ask("Key: ", true);
  if (pasted) save({ LITTLEDB_URL: address, LITTLEDB_API_KEY: pasted });
}

export async function connect() {
  const account = await signIn();
  console.log(`LittleDB: ${account.organization} / ${project}`);
  await ownProject(account);
  await deployed();
  await memory();
  await step("Let this app talk to it", async () => {
    const { allowedOrigins } = JSON.parse(await littledb(["settings", "show", agent, ...here])) as { allowedOrigins: string[] };
    const own = `http://127.0.0.1:${port}`;
    if (!allowedOrigins.includes(own)) await littledb(["origins", agent, [...allowedOrigins, own].join(","), ...here]);
    save({
      NEXT_PUBLIC_AGENT_URL: await littledb(["url", agent, ...here]),
      LITTLEDB_USER_SECRET: await littledb(["user-secret", agent, ...here]),
    });
  });
  await key(account.address);
}

async function deploy() {
  await step("Deploy the assistant", () => upload(setting("APP_URL")));
  await step("Give it to everyone", goLive);
}

export async function run(work = connect) {
  try {
    await work();
    return true;
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    console.error(error.message);
    return false;
  }
}

if (import.meta.main && !await run(process.argv[2] === "deploy" ? deploy : connect)) process.exitCode = 1;
