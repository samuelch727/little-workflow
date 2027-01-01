import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { UIDataError } from "@little-ui/ai-sdk";
import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { FunctionDraft } from "../agents/assistant/functions.ts";
import { functionsIn } from "../agents/assistant/live.ts";
import { addresses, network } from "../agents/assistant/network.ts";
import type { Who } from "../agents/assistant/who.ts";
import { db } from "./db.ts";
import type { Found, Order, Report } from "./function-runner.ts";
import { mayOpen, type Viewer } from "./page-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { roles } from "./roles.ts";
import { functionAnswer, page, pageFunction, pageVersion } from "./schema.ts";
import { forgetStores, sizeOf, storeFile, storeName, storeNamed, tryOut } from "./stores.ts";
import { whoOf } from "./who.ts";

// The functions that the assistant writes for its pages. They run here and never in the browser, in a program of their
// own with nothing of this app in it. See `function-runner.ts`.

/** In milliseconds. However many people look at a page, and however often it asks, a function runs at most this often. */
const pace = 5000;
/** A run is ended after this. */
const seconds = 60;
/** In characters. An answer is kept, and every page that is open gets it. */
const longest = 1_000_000;

export type Fn = typeof pageFunction.$inferSelect;
/** Reads one of the app's own sources, for the person that a function runs for. */
export type ReadSource = (source: string, query: unknown) => Promise<unknown>;

/** The assistant's new function. It is kept only when it works, also once it gets its own last answer back. */
export async function writeFunction(writer: Person, draft: FunctionDraft & { timeZone?: string }, read: ReadSource) {
  const { title, code, input = {}, perPerson = false, wakes = null, notifies = null, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = draft;
  const schedule = !draft.schedule ? null : "at" in draft.schedule ? { ...draft.schedule, timeZone } : draft.schedule;
  const store = draft.store === undefined ? undefined : storeNamed(writer.id, draft.store);
  const fn = { id: `fn_${randomBytes(6).toString("hex")}`, owner: writer.id, title, code, input: named(input), perPerson, wakes, notifies, schedule, timeZone, store: store?.id ?? null };
  const person = perPerson ? writer.id : everyone;
  const viewer = perPerson ? whoOf(writer) : undefined;
  const trial = store && await tryOut(storeFile(store.id));
  try {
    const first = await execute(fn, { input, scheduled: false, viewer, store: trial?.file }, read);
    // A rate needs some time between two answers.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const answer = await execute(fn, { input, last: first, scheduled: schedule !== null, viewer, store: trial?.file }, read)
      .catch((error: Error) => { throw new Error(`The second run, which got the first answer as \`last\`${schedule ? " and `scheduled`" : ""}: ${error.message}`); });
    if (wakes && !(answer !== null && typeof answer === "object" && "wake" in answer)) throw new Error("The answer has no `wake`. Say there what you should know when it wakes you, or null.");
    if (notifies) checkNotify(first, answer);
    const others = viewer && goesByViewer(code) && await Promise.all(somebodyElse(viewer).map(async other => {
      const result = execute(fn, { input, scheduled: false, viewer: other, store: trial?.file, readOnly: true }, read);
      return { viewer: { role: other.role, team: other.team }, ...await result.then(answer => ({ answer: shortened(answer, 1500) }), (error: Error) => ({ error: error.message })) };
    }));
    store?.keep();
    trial?.begin();
    db().insert(pageFunction).values(fn).run();
    const now = new Date();
    db().insert(functionAnswer).values({ function: fn.id, input: fn.input, person, answer, at: now, ranAt: now, ...schedule && { plannedAt: now, ...saysNow(answer) } }).run();
    return { function: fn.id, answer: shortened(answer), ...others && { others } };
  } catch (error) {
    return { error: (error as Error).message };
  } finally {
    trial?.drop();
  }
}

/** What an answer has for the assistant and for people's devices. */
export function saysNow(answer: unknown): { wake: unknown; notify: string | null } {
  const { wake = null, notify } = answer as { wake?: unknown; notify?: unknown };
  return { wake, notify: typeof notify === "string" && notify.trim() ? notify.trim() : null };
}

/** Of two runs, a second apart. */
function checkNotify(...answers: unknown[]) {
  const [first, second] = answers.map(answer => {
    const notify = answer !== null && typeof answer === "object" && "notify" in answer ? answer.notify : undefined;
    if (notify !== null && (typeof notify !== "string" || !notify.trim())) throw new Error("The answer has no `notify`. Give one short sentence there, which people get as it stands, or null.");
    return notify;
  });
  if (first && second && first !== second) throw new Error(`\`notify\` said "${first}" and a second later "${second}". People get a notification for each new sentence, so say the same one while nothing new happened.`);
}

/** Enough to see what the answer looks like. */
function shortened(answer: unknown, most = 4000) {
  const text = JSON.stringify(answer);
  return text.length <= most ? answer : `${text.slice(0, most)}… (${text.length} characters)`;
}

const goesByViewer = (code: string) => /\bviewer\b/u.test(code);

/** People who don't exist, with every other role and of another team, so the assistant sees what a page keeps from whom. What such a run reads in `data` is still read as the person who writes the function. */
const somebodyElse = ({ role, team }: Who): Who[] => [...roles.filter(other => other !== role).map(role => ({ role, team })), { role: "member" as const, team: "Another team" }]
  .map(other => ({ id: "somebody", name: "Somebody Else", email: "somebody.else@example.com", ...other }));

/** A function that this person's pages may run: their own, or one in a page that they may open. */
export function findFunction(viewer: Viewer, id: string): Fn | undefined {
  const fn = db().select().from(pageFunction).where(eq(pageFunction.id, id)).get();
  if (!fn || fn.owner === viewer.id) return fn;
  const shown = db().select({ id: page.id }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page))
    .where(and(mayOpen(viewer), sql`instr(${pageVersion.source}, ${id}) > 0`)).limit(1).get();
  return shown && fn;
}

/** What the assistant wrote before, so it can change it. */
export function readFunction(viewer: Viewer, id: string) {
  const fn = findFunction(viewer, id);
  if (!fn) throw new Refused(404, `There is no function ${id}.`);
  if (!mayRead(viewer, fn)) throw new Refused(403, "Only the person whose assistant wrote this function can read it, because it runs for each person apart. Write a new one.");
  const { title, code, input, perPerson, wakes, schedule, store } = fn;
  return { title, code, input: JSON.parse(input) as unknown, perPerson, ...wakes && { wakes }, ...schedule && { schedule }, ...store && { store: storeName(store) } };
}

/** Whether this person, and their assistant, can read the code of a function that they may run. */
export const mayRead = ({ id }: Pick<Viewer, "id">, { perPerson, owner }: Fn) => !perPerson || owner === id;

/** What a page runs, for its menu. */
export type Runs = Pick<Fn, "id" | "title" | "perPerson" | "wakes" | "notifies" | "schedule"> & {
  /** One that runs for each person apart shows it only to whoever wrote it, since it can say what others may not see. */
  code?: string;
  /** It goes by who looks. */
  knows: boolean;
  /** The addresses it reads, or the app's own sources. */
  reads: { name: string; url?: string }[];
  /** How much is in its database, in bytes. */
  stored?: number;
  /** When its schedule ran it last, and what went wrong then. */
  planned?: { at: string; error?: string };
};

/** The functions in what the assistant wrote for a page, for one person who looks at it. Their schedules run them for `owner`, who made the page. */
export function runsIn(source: string, owner: string, viewer: Pick<Viewer, "id">): Runs[] {
  const ids = functionsIn(source);
  if (!ids.length) return [];
  const found = db().select().from(pageFunction).where(inArray(pageFunction.id, ids)).all();
  return ids.flatMap(id => found.find(fn => fn.id === id) ?? []).map(fn => {
    const { id, title, code, input, perPerson, wakes, notifies, schedule, store } = fn;
    const text = `${code}\n${input}`;
    const reads: Runs["reads"] = addresses.filter(({ url }) => text.includes(new URL(url).host)).map(({ name, url }) => ({ name, url }));
    if (perPerson) for (const [, name] of code.matchAll(/\bdata\.(\w+)/gu)) if (!reads.some(each => each.name === name)) reads.push({ name: name! });
    const person = perPerson ? owner : everyone;
    const last = schedule && db().select().from(functionAnswer).where(answerTo({ function: id, input, person })).get();
    return {
      id, title, ...mayRead(viewer, fn) && { code }, perPerson, knows: perPerson && goesByViewer(code), wakes, notifies, schedule, reads, ...store && { stored: sizeOf(storeFile(store)) },
      ...last?.plannedAt && { planned: { at: last.plannedAt.toISOString(), ...last.error !== null && { error: last.error } } },
    };
  });
}

/** What goes with a person who is removed. A function stays when somebody else has it in a page of their own. */
export function forgetFunctions(person: string) {
  db().delete(functionAnswer).where(eq(functionAnswer.person, person)).run();
  const others = db().select({ source: pageVersion.source }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page)).where(ne(page.owner, person)).all();
  const used = others.flatMap(({ source }) => functionsIn(source));
  const gone = and(eq(pageFunction.owner, person), notInArray(pageFunction.id, used));
  const ids = db().select({ id: pageFunction.id }).from(pageFunction).where(gone).all().map(({ id }) => id);
  db().delete(page).where(eq(page.owner, person)).run();
  forgetStores(ids);
  db().delete(pageFunction).where(gone).run();
}

const everyone = "";
/** The runs that go on now. Next.js loads this file more than once, so they are kept outside it. */
const running = (globalThis as { functionRuns?: Map<string, Promise<void>> }).functionRuns ??= new Map();

type Key = Pick<typeof functionAnswer.$inferSelect, "function" | "input" | "person">;
const answerTo = (key: Key) => and(eq(functionAnswer.function, key.function), eq(functionAnswer.input, key.input), eq(functionAnswer.person, key.person));
const lastAnswer = (key: Key) => db().select().from(functionAnswer).where(answerTo(key)).get();

/** Runs it and keeps what it answers. While it does so already, it waits for that. */
function runOnce(fn: Fn, key: Key, scheduled: boolean, person: Person, read: ReadSource) {
  const name = JSON.stringify({ ...key, scheduled });
  const goes = running.get(name);
  if (goes) return goes;
  const began = new Date();
  // Somebody could otherwise write down what a function reads as another person, and read it themselves later.
  const readOnly = fn.perPerson && fn.owner !== person.id;
  const order = { input: JSON.parse(key.input), last: lastAnswer(key)?.answer ?? undefined, scheduled: scheduled && !(readOnly && fn.store), viewer: fn.perPerson ? whoOf(person) : undefined, store: fn.store ? storeFile(fn.store) : undefined, readOnly };
  const run = execute(fn, order, read)
    .then(answer => ({ answer, at: new Date(), error: null, ...scheduled && saysNow(answer) }), (error: Error) => ({ error: error.message }))
    .then(result => {
      const set = { ...result, ranAt: new Date(), ...scheduled && { plannedAt: began } };
      db().insert(functionAnswer).values({ ...key, ...set }).onConflictDoUpdate({ target: [functionAnswer.function, functionAnswer.input, functionAnswer.person], set }).run();
      forgetOld(fn, key);
    })
    .finally(() => running.delete(name));
  running.set(name, run);
  return run;
}

/** The answer of a function, and when it gave it. It runs only when its last run is long enough ago. */
export async function runFunction(fn: Fn, input: unknown, viewer: Person, read: ReadSource) {
  const key = { function: fn.id, input: named(input), person: fn.perPerson ? viewer.id : everyone };
  if (Date.now() - (lastAnswer(key)?.ranAt.getTime() ?? 0) >= pace) await runOnce(fn, key, false, viewer, read);
  const { answer, at, error } = lastAnswer(key)!;
  if (error !== null) throw new UIDataError(error, 502);
  return { at: at!.getTime(), answer };
}

/** What its schedule goes by. It runs with the input that it was tried with. */
const plannedKey = (fn: Fn, person: string): Key => ({ function: fn.id, input: fn.input, person: fn.perPerson ? person : everyone });
export const lastPlanned = (fn: Fn, person: string) => lastAnswer(plannedKey(fn, person));
export const runPlanned = (fn: Fn, person: Person, read: ReadSource) => runOnce(fn, plannedKey(fn, person.id), true, person, read);

/** A page can ask with ever other input. Only the last answers are kept, and the one that a schedule goes by. */
function forgetOld({ id, input }: Fn, { person }: Key) {
  const mine = and(eq(functionAnswer.function, id), eq(functionAnswer.person, person), ne(functionAnswer.input, input));
  const kept = db().select({ input: functionAnswer.input }).from(functionAnswer).where(mine).orderBy(desc(functionAnswer.ranAt)).limit(50);
  db().delete(functionAnswer).where(and(mine, notInArray(functionAnswer.input, kept))).run();
}

/** The same input has the same name, in whatever order its parts stand. */
const named = (input: unknown) => JSON.stringify(input ?? {}, (_, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);

/** The programs that wait for something to run. This too is kept outside the file. */
const idle = (globalThis as { idlePrograms?: { program: ChildProcess; timeZone: string | null }[] }).idlePrograms ??= [];
/** So many go on waiting. Starting one takes about a second. */
const ready = 3;

/** A program runs one function at a time, because one that waits for a slow server would hold up the others in it. It keeps the time zone that it began with. */
function takeProgram(timeZone: string | null) {
  const waits = idle.findIndex(each => each.timeZone === timeZone && each.program.connected);
  if (waits >= 0) return idle.splice(waits, 1)[0]!.program;
  const program = fork(join(/* turbopackIgnore: true */ process.cwd(), "lib", "function-runner.ts"), { env: { NODE_ENV: "production", ...timeZone && { TZ: timeZone } }, execArgv: ["--disable-warning=ExperimentalWarning"] });
  // The app can stop while the program waits.
  program.unref();
  program.channel?.unref();
  return program;
}

async function execute({ code, perPerson, timeZone }: Pick<Fn, "code" | "perPerson" | "timeZone">, order: Pick<Order, "input" | "scheduled" | "viewer" | "store" | "readOnly"> & { last?: unknown }, read: ReadSource) {
  const program = takeProgram(timeZone);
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
    program.send({ last: undefined, ...order, code, network: network(), seconds } satisfies Order);
  });
  clearTimeout(timer);
  program.removeAllListeners("message").removeAllListeners("exit");
  idle.push({ program, timeZone });
  const oldest = idle.length > ready ? idle.shift()!.program : undefined;
  if (oldest?.connected) oldest.disconnect();
  if ("error" in report) throw new Error(report.error);
  const { answer } = report;
  if (answer === undefined || answer === null) throw new Error("It gave no answer. Return an object.");
  const length = JSON.stringify(answer).length;
  if (length > longest) throw new Error(`Its answer has ${length} characters, and ${longest} is the most. Return less.`);
  return answer;
}
