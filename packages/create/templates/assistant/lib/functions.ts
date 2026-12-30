import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { UIDataError } from "@little-ui/ai-sdk";
import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { FunctionDraft } from "../agents/assistant/functions.ts";
import { functionsIn } from "../agents/assistant/live.ts";
import { addresses, network } from "../agents/assistant/network.ts";
import { db } from "./db.ts";
import type { Found, Order, Report } from "./function-runner.ts";
import { mayOpen, type Viewer } from "./page-access.ts";
import { functionAnswer, page, pageFunction, pageVersion, user } from "./schema.ts";

// The functions that the assistant writes for its pages. They run here and never in the browser, in a program of their
// own with nothing of this app in it. See `function-runner.ts`.

/** In milliseconds. However many people look at a page, and however often it asks, a function runs at most this often. */
const pace = 5000;
/** A run is ended after this. */
const seconds = 60;
/** In characters. An answer is kept, and every page that is open gets it. */
const longest = 1_000_000;

type Fn = typeof pageFunction.$inferSelect;
/** Reads one of the app's own sources, for the person that a function runs for. */
export type ReadSource = (source: string, query: unknown) => Promise<unknown>;

/** The assistant's new function. It is kept only when it works, also once it gets its own last answer back. */
export async function writeFunction(viewer: Viewer, draft: FunctionDraft, read: ReadSource) {
  const { title, code, input = {}, perPerson = false, wakes } = draft;
  const fn = { id: `fn_${randomBytes(6).toString("hex")}`, owner: viewer.id, title, code, input: named(input), perPerson, wakes: wakes ?? null };
  try {
    const first = await execute(fn, input, undefined, read);
    // A rate needs some time between two answers.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const answer = await execute(fn, input, first, read).catch((error: Error) => { throw new Error(`The second run, which got the first answer as \`last\`: ${error.message}`); });
    if (wakes && !(answer !== null && typeof answer === "object" && "wake" in answer)) throw new Error("The answer has no `wake`. Say there what you should know when it wakes you, or null.");
    db().insert(pageFunction).values(fn).run();
    const now = new Date();
    db().insert(functionAnswer).values({ function: fn.id, input: fn.input, person: perPerson ? viewer.id : everyone, answer, at: now, ranAt: now }).run();
    return { function: fn.id, answer: shortened(answer) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** Enough to see what the answer looks like. */
function shortened(answer: unknown) {
  const text = JSON.stringify(answer);
  return text.length <= 4000 ? answer : `${text.slice(0, 4000)}… (${text.length} characters)`;
}

/** A function that this person's pages may run: their own, or one in a page that they may open. */
export function findFunction(viewer: Viewer, id: string): Fn | undefined {
  const fn = db().select().from(pageFunction).where(eq(pageFunction.id, id)).get();
  if (!fn || fn.owner === viewer.id) return fn;
  const shown = db().select({ id: page.id }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page)).innerJoin(user, eq(user.id, page.owner))
    .where(and(mayOpen(viewer), sql`instr(${pageVersion.source}, ${id}) > 0`)).limit(1).get();
  return shown && fn;
}

/** What a page runs, for the list under it. */
export type Runs = Pick<Fn, "id" | "title" | "code" | "perPerson" | "wakes"> & {
  /** The addresses it reads, or the app's own sources. */
  reads: { name: string; url?: string }[];
};

/** The functions in what the assistant wrote for a page. */
export function runsIn(source: string): Runs[] {
  const ids = functionsIn(source);
  if (!ids.length) return [];
  const found = db().select().from(pageFunction).where(inArray(pageFunction.id, ids)).all();
  return ids.flatMap(id => found.find(fn => fn.id === id) ?? []).map(({ id, title, code, input, perPerson, wakes }) => {
    const text = `${code}\n${input}`;
    const reads: Runs["reads"] = addresses.filter(({ url }) => text.includes(new URL(url).host)).map(({ name, url }) => ({ name, url }));
    if (perPerson) for (const [, name] of code.matchAll(/\bdata\.(\w+)/gu)) if (!reads.some(each => each.name === name)) reads.push({ name: name! });
    return { id, title, code, perPerson, wakes, reads };
  });
}

/** What goes with a person who is removed. A function stays when somebody else has it in a page of their own. */
export function forgetFunctions(person: string) {
  db().delete(functionAnswer).where(eq(functionAnswer.person, person)).run();
  const others = db().select({ source: pageVersion.source }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page)).where(ne(page.owner, person)).all();
  const used = others.flatMap(({ source }) => functionsIn(source));
  db().delete(pageFunction).where(and(eq(pageFunction.owner, person), notInArray(pageFunction.id, used))).run();
}

const everyone = "";
/** The runs that go on now. Next.js loads this file more than once, so they are kept outside it. */
const running = (globalThis as { functionRuns?: Map<string, Promise<void>> }).functionRuns ??= new Map();

/** The answer of a function, and when it gave it. It runs only when its last run is long enough ago. */
export async function runFunction(fn: Fn, input: unknown, viewer: Pick<Viewer, "id">, read: ReadSource) {
  const key = { function: fn.id, input: named(input), person: fn.perPerson ? viewer.id : everyone };
  const here = and(eq(functionAnswer.function, key.function), eq(functionAnswer.input, key.input), eq(functionAnswer.person, key.person));
  const last = () => db().select().from(functionAnswer).where(here).get();
  const name = JSON.stringify(key);
  if (!running.has(name) && Date.now() - (last()?.ranAt.getTime() ?? 0) >= pace) {
    const run = execute(fn, input, last()?.answer ?? undefined, read)
      .then(answer => ({ answer, at: new Date(), error: null }), (error: Error) => ({ error: error.message }))
      .then(result => {
        const set = { ...result, ranAt: new Date() };
        db().insert(functionAnswer).values({ ...key, ...set }).onConflictDoUpdate({ target: [functionAnswer.function, functionAnswer.input, functionAnswer.person], set }).run();
        forgetOld(key);
      })
      .finally(() => running.delete(name));
    running.set(name, run);
  }
  await running.get(name);
  const { answer, at, error } = last()!;
  if (error !== null) throw new UIDataError(error, 502);
  return { at: at!.getTime(), answer };
}

/** A page can ask with ever other input. Only the last answers are kept. */
function forgetOld({ function: id, person }: { function: string; person: string }) {
  const mine = and(eq(functionAnswer.function, id), eq(functionAnswer.person, person));
  const kept = db().select({ input: functionAnswer.input }).from(functionAnswer).where(mine).orderBy(desc(functionAnswer.ranAt)).limit(50);
  db().delete(functionAnswer).where(and(mine, notInArray(functionAnswer.input, kept))).run();
}

/** The same input has the same name, in whatever order its parts stand. */
const named = (input: unknown) => JSON.stringify(input ?? {}, (_, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);

/** The programs that wait for something to run. This too is kept outside the file. */
const idle = (globalThis as { idlePrograms?: ChildProcess[] }).idlePrograms ??= [];
/** So many go on waiting. Starting one takes about a second. */
const ready = 3;

/** A program runs one function at a time, because one that waits for a slow server would hold up the others in it. */
function takeProgram() {
  for (let program = idle.pop(); program; program = idle.pop()) if (program.connected) return program;
  const program = fork(join(/* turbopackIgnore: true */ process.cwd(), "lib", "function-runner.ts"), { env: { NODE_ENV: "production" }, execArgv: ["--disable-warning=ExperimentalWarning"] });
  // The app can stop while the program waits.
  program.unref();
  program.channel?.unref();
  return program;
}

async function execute({ code, perPerson }: Pick<Fn, "code" | "perPerson">, input: unknown, last: unknown, read: ReadSource) {
  const program = takeProgram();
  // The program ends the run itself. Only when it can't, it is ended too.
  const timer = setTimeout(() => program.kill("SIGKILL"), (seconds + 5) * 1000);
  const report = await new Promise<Exclude<Report, { read: number }>>(resolve => {
    program.on("message", async (report: Report) => {
      if (!("read" in report)) return resolve(report);
      const { read: which, source, query } = report;
      const found: Found = { read: which, ...perPerson ? await read(source, query).then(value => ({ value }), (error: Error) => ({ error: error.message }))
        : { error: `To read \`data.${source}\`, set perPerson. Then it runs for each person apart.` } };
      if (program.connected) program.send(found);
    });
    program.on("exit", () => resolve({ error: "It stopped before it had an answer." }));
    program.send({ code, input, last, network: network(), seconds } satisfies Order);
  });
  clearTimeout(timer);
  program.removeAllListeners("message").removeAllListeners("exit");
  if (program.connected && idle.length < ready) idle.push(program);
  else if (program.connected) program.disconnect();
  if ("error" in report) throw new Error(report.error);
  const { answer } = report;
  if (answer === undefined || answer === null) throw new Error("It gave no answer. Return an object.");
  const length = JSON.stringify(answer).length;
  if (length > longest) throw new Error(`Its answer has ${length} characters, and ${longest} is the most. Return less.`);
  return answer;
}
