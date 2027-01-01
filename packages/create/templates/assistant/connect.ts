import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { signUserToken } from "@little-stack/littledb/agents/server";
import { company } from "./lib/brand.ts";
import { sample } from "./lib/company.ts";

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
function show(args: string[], unfinished = "The sign-in did not finish. Run this again.") {
  return new Promise<void>((done, fail) => {
    spawn(process.execPath, [cli, ...args], { env: signedIn(), stdio: "inherit" }).on("close", code => code === 0 ? done() : fail(new Problem(unfinished)));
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

/** The project is called like this folder, so two copies of the app don't share one. */
const project = process.env.LITTLEDB_PROJECT ?? (basename(process.cwd()).toLowerCase().replace(/[^a-z\d]+/gu, "-").replace(/^-+|-+$/gu, "") || "team-assistant");
const here = ["--project", project];
const name = sample ? company : `${company} assistant`;
const own = `http://127.0.0.1:${port}`;

/**
 * One approval in the browser signs this terminal in, makes the project, and gives this app its key. The Memory page and
 * the thumbs need that key, and it opens everyone's notes, so a person has to allow it. LittleDB then shows a guide.
 */
async function signIn() {
  const signedIn = () => littledb(["whoami"]).then(text => text.split("\n")[1]);
  // Without a person at this terminal, for example in a script, an earlier sign-in is enough.
  const already = setting("LITTLEDB_API_KEY") || !process.stdin.isTTY ? await signedIn().catch(() => undefined) : undefined;
  if (already) return already;
  console.log("Sign in to LittleDB. An owner or admin of the organization approves it in the browser.\nNo LittleDB account? Press Ctrl+C and run npm run dev, which needs none.");
  const guide = ["--guide", "pebble", "--name", name, "--app", own, "--save-to", settingsFile, ...here];
  await show(["login", ...setting("LITTLEDB_API_KEY") ? here : guide]);
  if (!sample) await leaveSample();
  return signedIn();
}

/**
 * The approval begins a guide about the sample company, and lets its chats improve the assistant for everyone, because
 * nobody in it is real. An app of your own company has neither: what a team says stays in that team.
 */
export async function leaveSample() {
  const left = await fetch(`${setting("LITTLEDB_URL")}/v1/guide`, {
    method: "POST", headers: { authorization: `Bearer ${setting("LITTLEDB_API_KEY")}`, "content-type": "application/json" }, body: JSON.stringify({ own: true }),
  }).then(answer => answer.ok, () => false);
  if (!left) console.log(`\nLittleDB may still use what one team says to improve the assistant for the others. To stop that, run:\n  npx littledb groups close company main --project ${project}\n`);
}

async function ownProject() {
  const { projects } = JSON.parse(await littledb(["projects", "list", "--json"])) as { projects: { slug: string }[] };
  if (!projects.some(({ slug }) => slug === project)) await step(`Make the project ${project}`, () => littledb(["projects", "create", name, "--slug", project]));
}

/** Deploys the assistant as it is in this folder. LittleDB connects only to the MCP servers it sees now, so it has to know the app's address. */
const upload = (address?: string) => littledb(["deploy", "agents/assistant", "--branch", "dev", ...here], { env: address ? { APP_URL: address } : {} });
const goLive = () => littledb(["promote", agent, "dev", ...here]);

/** Deploys the assistant the first time, and again when LittleDB has a new address for this computer. Your later changes wait for `npm run deploy`. Says whether people reached it already. */
async function deployed() {
  // An earlier run may have stopped between the two commands, so only a version that people reach counts.
  const live = /\[serving: [^\]]*\bmain\b/u.test(await littledb(["versions", agent, ...here]).catch(() => ""));
  if (!live) await step("Deploy the assistant", () => upload(setting("APP_URL"))); // LittleDB has an address only for an assistant it knows.
  const again = passesOn(setting("APP_URL")) && await reachable();
  if (!live && !again) await goLive();
  // Every helper is a turn of the person who asked. LittleDB starts with ten a minute.
  if (!live) await littledb(["settings", "set", agent, "--limits", JSON.stringify({ turnsPerUserPerMinute: 60 }), ...here]);
  return live;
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
export const cannotCall = "The assistant can't call this app, so it goes without the tools that the app gives it.";

/** The routes of this app that LittleDB can call while the app runs here. Nothing else of this computer can be reached. */
const routes = ["/api/mcp", "/api/tools", "/api/agent-params", "/api/assistant-acted"];
const listen = ["listen", "--agent", agent, "--branch", "main", ...routes.flatMap(route => ["--path", route]), ...here];

/** LittleDB's address for this computer. It stays the same until you sign in again. */
export const addressHere = () => littledb([...listen, "--print-address"]);
/** Passes LittleDB's calls on to this app, until it is stopped. It shows each call. */
export const passOn = () => spawn(process.execPath, [cli, ...listen, "--forward", `http://127.0.0.1:${port}`], { env: signedIn(), stdio: ["ignore", "inherit", "inherit"] });
/** An app with an address of its own needs none of this. */
export const passesOn = (address: string | undefined) => !address || /\/listen\/lst_\w+$/u.test(address);

/** Nothing of a team reaches another one, and every team is inside the company. `groupsOf` in `lib/littledb.ts` signs both. */
async function groups() {
  const { groups } = JSON.parse(await littledb(["groups", "--json", ...here])) as { groups: { name: string; new?: boolean }[] };
  const missing = (name: string) => groups.find(group => group.name === name)?.new ?? true; // What you chose in LittleDB stays.
  if (!missing("company") && !missing("team")) return;
  await step("Keep teams apart", async () => {
    const set = (name: string, ...inside: string[]) => missing(name) && littledb(["groups", groups.some(group => group.name === name) ? "set" : "add", name, "--keeps-apart", ...inside, ...here]);
    await set("company");
    await set("team", "--inside", "company");
  });
}

/**
 * An app from before it signed the company saved its memory under the team alone, and nobody finds that any more.
 * An admin says once, in the browser, that it is this company's. Whatever comes of it, the assistant runs.
 */
async function memoryFromBefore() {
  const adopt = ["groups", "adopt", "company", "main", ...here];
  try {
    const before = JSON.parse(await littledb(["api", "GET", "/v1/groups/company/before", ...here])) as { layers: unknown[]; workflows: number; more: boolean; adopted: unknown };
    if (before.adopted || !before.layers.length && !before.workflows && !before.more) return;
    console.log("\nThe assistant has memory from before this version. An admin says in the browser that it is this company's.");
    if (!process.stdin.isTTY) throw new Problem("Nobody is at this terminal to approve it.");
    await show(adopt, "It was not approved.");
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    console.log(`${error.message}\nThe assistant doesn't use that memory until you run:\n  npx littledb ${adopt.join(" ")}\n`);
  }
}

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

/** LittleDB tests a fix on questions with known answers. A person confirms the answers there first. */
const checks = () => step(existsSync("agents/assistant/cases") ? "Bring 35 questions with known answers" : "Bring the checks of its answers", () => littledb(["checks", "apply", "agents/assistant", "--no-approval", ...here]))
  .catch((error: Error) => console.log(`  Without them LittleDB can't test a fix. Run npm run connect to try again. ${error.message}`));

export async function connect() {
  console.log(`LittleDB: ${await signIn()} / ${project}`);
  await ownProject();
  const already = await deployed();
  await groups();
  if (already) await memoryFromBefore();
  await memory();
  await step("Let this app talk to it", async () => {
    const { allowedOrigins } = JSON.parse(await littledb(["settings", "show", agent, ...here])) as { allowedOrigins: string[] };
    // `BETTER_AUTH_URL` is there when other devices open the app too.
    const missing = [own, setting("BETTER_AUTH_URL")].flatMap(address => address ? new URL(address).origin : []).filter(origin => !allowedOrigins.includes(origin));
    if (missing.length) await littledb(["origins", agent, [...allowedOrigins, ...missing].join(","), ...here]);
    save({
      NEXT_PUBLIC_AGENT_URL: await littledb(["url", agent, ...here]),
      LITTLEDB_USER_SECRET: await littledb(["user-secret", agent, ...here]),
    });
  });
  await checks();
}

async function deploy() {
  await step("Deploy the assistant", () => upload(setting("APP_URL")));
  await step("Give it to everyone", goLive);
  await groups();
  await memoryFromBefore();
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
