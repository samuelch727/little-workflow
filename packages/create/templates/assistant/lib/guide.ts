import { fork } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sample } from "./company.ts";
import { dataFolder } from "./db.ts";
import { connection } from "./littledb.ts";
import { Refused } from "./refused.ts";

// The first `npm start` begins a guide that goes through LittleDB's pages and this app. LittleDB keeps how far it is, for
// both. It is only there while the app runs on your computer and shows the sample company, so a built app has none of it. To leave it out, delete
// this file, `lib/guide-state.ts`, `components/guide.tsx` and `app/api/guide`, and what the type checker then points to.

const Known = z.object({
  /** The project's address in LittleDB. */
  home: z.string(),
  steps: z.number(),
  done: z.array(z.number()),
  /** The step to take now. */
  next: z.number().nullable(),
  /** The person left the guide. */
  ended: z.boolean(),
  /** The answer they said was wrong. */
  trace: z.string().nullable(),
  /** `waits`: its test is over, and a person decides. */
  fix: z.object({ id: z.string(), status: z.string(), waits: z.boolean(), decidedAt: z.string().nullable() }).nullable(),
  /** What LittleDB asks before it writes the fix, on this issue. */
  question: z.object({ issue: z.number(), text: z.string() }).nullish(),
});
export type Practice = { running: boolean; finished: number; of: number; problem?: string };
export type Guide = z.infer<typeof Known> & { practice: Practice };

export const Note = z.object({ done: z.array(z.number()), ended: z.boolean(), trace: z.string(), ready: z.literal(true) }).partial();
type Note = z.infer<typeof Note>;

// Next.js builds each route on its own, so they share this through `globalThis`.
const shared = globalThis as typeof globalThis & { guide?: { none?: boolean; practice?: Practice } };
const here = shared.guide ??= {};

function littledb() {
  const { NODE_ENV, LITTLEDB_URL: url, LITTLEDB_API_KEY: key } = process.env;
  return sample && NODE_ENV !== "production" && url && key && connection() ? { url: `${url.replace(/\/$/u, "")}/v1/guide`, key } : null;
}

/** Whether there can be a guide. */
export const guided = () => !here.none && littledb() !== null;

async function ask(note?: Note) {
  const address = littledb();
  if (!address || here.none) return null;
  const response = await fetch(address.url, {
    headers: { authorization: `Bearer ${address.key}`, ...note && { "content-type": "application/json" } },
    ...note && { method: "POST", body: JSON.stringify(note) }, signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (response?.status === 404) return none();
  if (!response?.ok) throw new Refused(502, "LittleDB did not answer. Try again.");
  return z.object({ guide: Known.nullish() }).parse(await response.json()).guide ?? null;
}

/** Without a guide in this project, or after its end, the app doesn't ask again until it starts anew. */
function none() {
  here.none = true;
  return null;
}

/** How far the guide is, or null when there is none. */
export async function guide(): Promise<Guide | null> {
  if (!guided()) return null;
  const found = await ask();
  if (!found || found.done.includes(found.steps)) none();
  return found && { ...found, practice: practice() };
}

export async function note(what: Note) {
  if (Object.keys(what).length) await ask(what);
}

/** The person said that an answer was wrong. Later complaints are not the guide's. The complaint counts either way. */
export async function noteComplaint(trace: string, comment: boolean) {
  try {
    if ((await guide())?.next === 6) await note({ trace, ...comment && { done: [6] } });
  } catch {} // LittleDB did not answer.
}

// The practice chats go on while the person looks around. A run that broke off goes on where it was.

const practiceFile = join(dataFolder, "practice.json");
const chats = () => readFileSync(join(process.cwd(), "practice", "scenarios.jsonl"), "utf8").trim().split("\n").length;

function practice(): Practice {
  if (here.practice) return here.practice;
  try {
    const { agent, finished, of } = JSON.parse(readFileSync(practiceFile, "utf8")) as Practice & { agent: string };
    if (agent === connection()?.id) return { running: false, finished, of };
  } catch {} // It never ran.
  return { running: false, finished: 0, of: chats() };
}

export function startPractice() {
  const agent = connection();
  const before = practice();
  if (!agent || before.running) return;
  here.practice = { ...before, running: true, problem: undefined };
  const program = fork(join(/* turbopackIgnore: true */ process.cwd(), "practice", "run.ts"), [`guide-${agent.id}`], {
    env: { ...process.env, LITTLEDB_PRACTICE_URL: agent.url }, execArgv: ["--disable-warning=ExperimentalWarning"], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let words = "";
  program.stderr!.on("data", chunk => { words += chunk; });
  program.on("message", ({ finished, of }: Practice) => {
    here.practice = { running: true, finished, of };
    writeFileSync(practiceFile, JSON.stringify({ agent: agent.id, finished, of }));
  });
  program.on("close", code => {
    const problem = code === 0 ? undefined : /^\w*Error: (.+)$/mu.exec(words)?.[1] ?? "The chats stopped.";
    here.practice = { ...practice(), running: false, problem };
  });
}
