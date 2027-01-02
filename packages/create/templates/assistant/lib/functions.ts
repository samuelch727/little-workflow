import { randomBytes } from "node:crypto";
import { UIDataError } from "@little-ui/ai-sdk";
import { and, desc, eq, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import type { FunctionDraft } from "../agents/assistant/functions.ts";
import { functionsIn } from "../agents/assistant/live.ts";
import { addresses, network } from "../agents/assistant/network.ts";
import type { Who } from "../agents/assistant/who.ts";
import { cameInto, isNewest as newest, ownInput, stateOf, type DataInput } from "./data-inputs.ts";
import { db } from "./db.ts";
import type { Order, Place } from "./function-runner.ts";
import { mayOpen, type Viewer } from "./page-access.ts";
import type { Person } from "./people.ts";
import { inProgram } from "./programs.ts";
import { Refused } from "./refused.ts";
import { roles } from "./roles.ts";
import { dataInput, functionAnswer, page, pageFunction, pageStore, pageVersion, user } from "./schema.ts";
import { refusals } from "./store.ts";
import { changedNow, copyOf, forgetStoresOf, inPostgres, inTurn, placeOf, rightOf, rightOfFunction, sizeOf, storeName, storeNamed, tryOut, type Trial } from "./stores.ts";
import { whoOf } from "./who.ts";

// The functions that the assistant writes for its pages. They run here and never in the browser, in a program of their
// own with nothing of this app in it. See `function-runner.ts`.

/** In milliseconds. However many people look at a page, and however often it asks, a function runs at most this often. */
const pace = 5000;
/** A run is ended after this. */
const seconds = 60;

export type Fn = typeof pageFunction.$inferSelect;
/** Reads one of the app's own sources, for the person that a function runs for. */
export type ReadSource = (source: string, query: unknown) => Promise<unknown>;

type Draft = FunctionDraft & { timeZone?: string };

/** The assistant's new function. When it writes two at once for the same new database, the second waits for the first, and finds it there. */
export function writeFunction(writer: Person, draft: Draft, read: ReadSource) {
  const { store } = draft, write = () => writeNow(writer, draft, read);
  return store === undefined || db().select({ id: pageStore.id }).from(pageStore).where(and(eq(pageStore.owner, writer.id), eq(pageStore.name, store))).get() ? write() : inTurn(`${writer.id} begins ${store}`, write);
}

/** It is kept only when it works, also once it gets its own last answer back. */
async function writeNow(writer: Person, draft: Draft, read: ReadSource) {
  const { title, code, input = {}, perPerson = false, wakes = null, notifies = null, saves = null, receives = null, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = draft;
  const schedule = !draft.schedule ? null : "at" in draft.schedule ? { ...draft.schedule, timeZone } : draft.schedule;
  let store: ReturnType<typeof storeNamed> | undefined;
  try { store = draft.store === undefined ? undefined : storeNamed(writer, draft.store); } catch (error) { return { error: (error as Error).message }; }
  const theirs = store && !store.known ? sameStore(writer, draft.store!) : undefined;
  if (theirs) return { error: `${theirs.owner}'s page "${theirs.title}" has a database with this name, and yours would begin empty. ${theirs.owner} hasn't shared it with this person. They can ask ${theirs.owner} to do that, under Data in the menu of that page. `
    + `Until then, take the page's own function for what is in it: read_function gives you its answer, and \`useQuery("run", { function: "${theirs.id}" })\` shows it. What it doesn't answer, say that you can't see it, and never that there is nothing. To begin a database of this person's own, give it another name.` };
  const mayOnlyRead = store?.right === "read";
  let came: ReturnType<typeof cameInto> = [];
  if (receives) try { came = cameInto(ownInput(writer, receives.input).id); } catch { return { error: `This person has no input "${receives.input}". read_input has those that are there, and make_input makes one.` }; }
  if (mayOnlyRead && (saves || receives)) return { error: `This person may only read the database "${draft.store}", so nothing can be saved in it from a page of theirs. Its owner can let them change it, under Data in the menu of its page.` };
  const fn = { id: `fn_${randomBytes(6).toString("hex")}`, owner: writer.id, title, code, input: named(input), perPerson, wakes, notifies, schedule, saves, receives, timeZone, store: store?.id ?? null };
  const person = perPerson ? writer.id : everyone;
  const viewer = perPerson ? whoOf(writer) : undefined;
  let trial: Trial | undefined, examples: Trial | undefined;
  try {
    trial = store && await tryOut(store);
    if ((saves || receives) && !trial) throw new Error("To save something, it needs a `store`.");
    if (receives && !receives.examples?.length && !came.length) throw new Error("Nothing came into this input yet. Give `examples` of what you expect, or wait for the first one.");
    if (receives && !exports(code, "receive")) throw new Error("With `receives`, the file exports a function `receive` too.");
    if (!receives && exports(code, "receive")) throw new Error("The file exports `receive`. Say in `receives` which input comes to it.");
    if (saves && !exports(code, "save")) throw new Error("With `saves`, the file exports a function `save` too.");
    if (!saves && exports(code, "save")) throw new Error("The file exports `save`. Give examples of what the page sends to it in `saves`.");
    const by = { person: writer.id, name: writer.name, through: title }, real = { by, readOnly: mayOnlyRead };
    const first = await execute(fn, { input, scheduled: false, viewer, store: trial?.place, ...real }, read);
    // A rate needs some time between two answers.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const { answer, endless } = await executed(fn, { input, last: first, scheduled: schedule !== null && !mayOnlyRead, viewer, store: trial?.place, ...real }, read)
      .catch((error: Error) => { throw new Error(`The second run, which got the first answer as \`last\`${schedule ? " and `scheduled`" : ""}: ${error.message}`); });
    if (wakes && !(answer !== null && typeof answer === "object" && "wake" in answer)) throw new Error("The answer has no `wake`. Say there what you should know when it wakes you, or null.");
    if (notifies) checkNotify(first, answer);
    const said = <Value>(result: Promise<Value>) => result.then(answer => ({ answer: shortened(answer, 1500) }), (error: Error) => ({ error: error.message }));
    const strangers = goesByViewer(code) && (perPerson || saves) ? somebodyElse(writer).map(viewer => ({ viewer, saves: [] as Awaited<ReturnType<typeof said>>[] })) : [];
    // The examples begin with an empty store, and none of them stays. So one can name what another added, however full the real one is.
    examples = saves || receives ? await trial!.empty() : undefined;
    if (examples) await execute(fn, { input, scheduled: false, viewer, store: examples.place }, read);
    for (const [index, example] of receives?.examples?.entries() ?? []) {
      await receiveAt(examples!.place, fn, example, new Date(), writer).catch((error: Error) => { throw new Error(`\`receive\` with example ${index + 1}: ${error.message}`); });
    }
    // What really came may be something that it is right to refuse, such as another thing that was sent here by mistake.
    const refused: { what: unknown; error: string }[] = [];
    for (const { what, at } of came) await receiveAt(examples!.place, fn, what, at, writer).catch((error: Error) => void refused.push({ what: shortened(what, 1500), error: error.message }));
    const saved = [];
    for (const [index, example] of saves?.entries() ?? []) {
      // The others try it first, such as to remove what the writer added. Theirs is taken back.
      for (const each of strangers) each.saves.push(await said(save(fn, example, each.viewer, examples!.place, "try").finally(() => examples!.again())));
      saved.push(shortened(await save(fn, example, whoOf(writer), examples!.place).catch((error: Error) => { throw new Error(`\`save\` with example ${index + 1}: ${error.message}`); }), 1500));
    }
    const after = examples && await execute(fn, { input, last: answer, scheduled: false, viewer, store: examples.place }, read);
    // What it keeps has to be there before others look, because for them it only reads.
    if (trial && (mayOnlyRead || !trial.keep())) await execute(fn, { input, last: answer, scheduled: false, viewer, store: placeOf(store!.id), ...real }, read);
    const others = await Promise.all(strangers.map(async ({ viewer, saves: may }) => ({
      viewer: { role: viewer.role, team: viewer.team },
      ...perPerson && await said(execute(fn, { input, scheduled: false, viewer, store: examples?.place ?? (store && placeOf(store.id)), readOnly: true }, read)),
      ...saves && { saves: may },
    })));
    db().insert(pageFunction).values(fn).run();
    const now = new Date();
    db().insert(functionAnswer).values({ function: fn.id, input: fn.input, person, answer, at: now, ranAt: now, ...schedule && { plannedAt: now, ...saysNow(answer) } }).run();
    return { function: fn.id, answer: shortened(answer), ...endless && { careful: tooLong(endless) }, ...receives && { arrived: { tried: came.length, ...refused.length > 0 && { refused } } }, ...saves && { saves: saved }, ...after !== undefined && { answerAfter: shortened(after) }, ...others.length > 0 && { others } };
  } catch (error) {
    return { error: (error as Error).message, ...trial && typeof trial.place !== "string" && { database: "It is a PostgreSQL, and no SQLite. The postgres skill says what is different there." } };
  } finally {
    await Promise.all([trial, examples].map(each => each?.drop().catch(error => console.error("What a function was tried in could not be removed.", error))));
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

const tooLong = (queries: string[]) => `Nothing limits what these give: ${queries.map(sql => `"${sql.replace(/\s+/gu, " ").trim()}"`).join(", ")}. A page that draws more than 300 rows gets slow, and with some more it doesn't open. `
  + "When people can add that many, give them a limit, and search and count in the database, as the pages-that-save skill says under \"A list that grows\".";

/** Somebody else's page that this person can open, with a store of this name. */
function sameStore(viewer: Viewer, name: string) {
  const same = db().select({ id: pageFunction.id, title: pageVersion.title, owner: user.name }).from(pageFunction).innerJoin(pageStore, eq(pageStore.id, pageFunction.store))
    .innerJoin(pageVersion, sql`instr(${pageVersion.source}, ${pageFunction.id}) > 0`).innerJoin(page, eq(page.id, pageVersion.page)).innerJoin(user, eq(user.id, pageStore.owner));
  return same.where(and(eq(pageStore.name, name), ne(pageStore.owner, viewer.id), mayOpen(viewer))).orderBy(desc(pageVersion.at)).limit(1).get();
}

/** Enough to see what the answer looks like. */
export function shortened(answer: unknown, most = 4000) {
  const text = JSON.stringify(answer);
  return text.length <= most ? answer : `${text.slice(0, most)}… (${text.length} characters)`;
}

/** Whether it can read the company's data. The word stands somewhere in its code then, or it gets nothing. */
const readsData = ({ code, perPerson }: Pick<Fn, "code" | "perPerson">) => perPerson && /\bdata\b/u.test(code);
const goesByViewer = (code: string) => /\bviewer\b/u.test(code);
const exports = (code: string, name: "save" | "receive") => new RegExp(`\\bexport\\s+(?:(?:async\\s+)?function|const|let)\\s+${name}\\b|\\bexport\\s*\\{[^}]*\\b${name}\\b`, "u").test(code);

/** People who don't exist, with every other role and of another team, so the assistant sees what a page keeps from whom. What such a run reads in `data` is still read as the person who writes the function. */
const somebodyElse = ({ role, team }: Who): Who[] => [...roles.filter(other => other !== role).map(role => ({ role, team })), { role: "member" as const, team: "Another team" }]
  .map(other => ({ id: "somebody", name: "Somebody Else", email: "somebody.else@example.com", ...other }));

/** Whether people save something in its database, or something arrives there, with this function or with another one. */
const hasEntries = ({ store }: Fn) => store !== null
  && db().select({ id: pageFunction.id }).from(pageFunction).where(and(eq(pageFunction.store, store), or(isNotNull(pageFunction.saves), isNotNull(pageFunction.receives)))).limit(1).get() !== undefined;

/** A function that this person's pages may run: their own, or one in a page that they may open. What people saved is there only for whoever its writer shows it to now, and for whoever may read that database anyway. An earlier version of the page, or a page that somebody made from it, shows nothing after that. */
export function findFunction(viewer: Viewer, id: string): Fn | undefined {
  const fn = db().select().from(pageFunction).where(eq(pageFunction.id, id)).get();
  if (!fn || fn.owner === viewer.id) return fn;
  const shown = db().select({ id: page.id }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page))
    .where(and(mayOpen(viewer), ...fn.owner && hasEntries(fn) && !rightOf(viewer, fn.store!) ? [eq(page.owner, fn.owner), newest] : [], sql`instr(${pageVersion.source}, ${id}) > 0`)).limit(1).get();
  return shown && fn;
}

/** What somebody reads who can't run a function, in the page that they have open or as the assistant. */
export const notHere = (id: string) => db().select({ id: pageFunction.id }).from(pageFunction).where(eq(pageFunction.id, id)).get() ? "This page has changed, or it isn't shared with you any more. Load it again." : `There is no function ${id}.`;

/** Why this person can't save with a function from where they are, if they can't. Somebody else's saves only in a page of its writer, as that is now: the page says whose it is and asks first when it has to. In a chat nothing does. */
export function whyNotSave(viewer: Viewer, fn: Fn, from: string | null | undefined) {
  if (fn.owner === viewer.id) return;
  const shown = from && db().select({ owner: page.owner, source: pageVersion.source }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page))
    .where(and(mayOpen(viewer), eq(page.id, from), newest)).get();
  if (!shown || shown.owner !== fn.owner) return "Somebody else made this. Open their page to save something in it.";
  // A version that only shows, such as after a vote, has no `actions` in it: a page can use them only by that name.
  if (!functionsIn(shown.source).includes(fn.id) || !/\bactions\b/u.test(shown.source)) return notHere(fn.id);
}

/** In characters. So much of an answer the assistant reads at once. */
const readAtOnce = 20_000;

/** What the assistant wrote before, so it can change it, and what that answers this person now. With an `asked` it answers that. */
export async function readFunction(viewer: Person, id: string, read: ReadSource, asked?: unknown) {
  const fn = findFunction(viewer, id);
  if (!fn) throw new Refused(404, `There is no function ${id}.`);
  const { title, code, perPerson, wakes, schedule, saves, receives, store } = fn, input = JSON.parse(fn.input) as unknown;
  const now = await lookAt(fn, asked ?? input, viewer, read).then(answer => ({ answer: shortened(answer, readAtOnce) }), (error: Error) => ({ error: error.message }));
  if (!mayRead(viewer, fn)) return { title, ...now, code: "Only the person whose assistant wrote this can read the code, because it runs for each person apart. To change it, write a new one." };
  return { title, ...now, code, input, perPerson, ...wakes && { wakes }, ...schedule && { schedule }, ...saves && { saves }, ...receives && { receives }, ...store && { store: storeName(store) } };
}

/** Whether this person, and their assistant, can read the code of a function that they may run. */
export const mayRead = ({ id }: Pick<Viewer, "id">, { perPerson, owner }: Fn) => !perPerson || owner === id;

/** What a page runs, for its menu. */
export type Runs = Pick<Fn, "id" | "title" | "perPerson" | "wakes" | "notifies" | "schedule"> & {
  /** One that runs for each person apart shows it only to whoever wrote it, since it can say what others may not see. */
  code?: string;
  /** It goes by who looks. */
  knows: boolean;
  /** It keeps what people enter. */
  saves: boolean;
  /** Something outside sends to it. How that stands only its owner knows. */
  receives?: { name: string; from: string } | DataInput;
  /** It can read the company's data as whoever looks. */
  company: boolean;
  /** The addresses it reads, or the app's own sources. */
  reads: { name: string; url?: string }[];
  /** How much is in its database, in bytes. Null when a Postgres has it. */
  stored?: number | null;
  /** That database, for somebody who may read all of it. */
  store?: { id: string; name: string };
  /** When its schedule ran it last, and what went wrong then. */
  planned?: { at: string; error?: string };
};

/** The functions in what the assistant wrote for a page, for one person who looks at it. Their schedules run them for `owner`, who made the page. */
export function runsIn(source: string, owner: string, viewer: Viewer): Runs[] {
  const ids = functionsIn(source);
  if (!ids.length) return [];
  const found = db().select().from(pageFunction).where(inArray(pageFunction.id, ids)).all();
  return ids.flatMap(id => found.find(fn => fn.id === id) ?? []).map(fn => {
    const { id, title, code, input, perPerson, wakes, notifies, schedule, saves, receives, store } = fn;
    const text = `${code}\n${input}`;
    const reads: Runs["reads"] = addresses.filter(({ url }) => text.includes(new URL(url).host)).map(({ name, url }) => ({ name, url }));
    if (perPerson) for (const [, name] of code.matchAll(/\bdata\.(\w+)/gu)) if (!reads.some(each => each.name === name)) reads.push({ name: name! });
    const person = perPerson ? owner : everyone;
    const last = schedule && db().select().from(functionAnswer).where(answerTo({ function: id, input, person })).get();
    return {
      id, title, ...mayRead(viewer, fn) && { code }, perPerson, knows: perPerson && goesByViewer(code), saves: saves !== null, ...receives && receivesOf(receives.input, viewer), company: readsData(fn), wakes, notifies, schedule, reads, ...store && { stored: inPostgres(store) ? null : sizeOf(store), ...rightOf(viewer, store) && { store: { id: store, name: storeName(store)! } } },
      ...last?.plannedAt && { planned: { at: last.plannedAt.toISOString(), ...last.error !== null && { error: !perPerson || viewer.id === owner ? last.error : "Only the owner of the page sees why." } } },
    };
  });
}

function receivesOf(id: string, viewer: Viewer): Pick<Runs, "receives"> {
  const input = db().select().from(dataInput).where(eq(dataInput.id, id)).get();
  if (!input) return {};
  const { last: _, ...state } = stateOf(input);
  return { receives: input.person === viewer.id ? state : { name: input.name, from: input.from } };
}

/** What goes with a person who is removed. A function stays when somebody else has it in a page of their own. */
export function forgetFunctions(person: string) {
  db().delete(functionAnswer).where(eq(functionAnswer.person, person)).run();
  const others = db().select({ source: pageVersion.source }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page)).where(ne(page.owner, person)).all();
  const used = others.flatMap(({ source }) => functionsIn(source));
  const gone = and(eq(pageFunction.owner, person), notInArray(pageFunction.id, used));
  const ids = db().select({ id: pageFunction.id }).from(pageFunction).where(gone).all().map(({ id }) => id);
  forgetStoresOf(person);
  db().delete(page).where(eq(page.owner, person)).run();
  db().delete(pageFunction).where(gone).run();
}

const everyone = "";
/** The runs that go on now. Next.js loads this file more than once, so they are kept outside it. */
const running = (globalThis as { functionRuns?: Map<string, Promise<void>> }).functionRuns ??= new Map();

type Key = Pick<typeof functionAnswer.$inferSelect, "function" | "input" | "person">;
const answerTo = (key: Key) => and(eq(functionAnswer.function, key.function), eq(functionAnswer.input, key.input), eq(functionAnswer.person, key.person));
const lastAnswer = (key: Key) => db().select().from(functionAnswer).where(answerTo(key)).get();
/** When somebody saved something last in each store. This too is kept outside the file. */
const saved = (globalThis as { savedInPages?: Map<string, number> }).savedInPages ??= new Map();
const savedAt = ({ store }: Fn) => saved.get(store ?? "") ?? 0;
/** What people save, or change in a database, goes one after the other there. The pages then ask for new answers at once. */
export const saveInTurn = <Result>(store: string, work: () => Promise<Result>) => inTurn(store, () => work().finally(() => saved.set(store, Date.now())));

/** A copy of a store for one try of a page, as the assistant uses it before people do. What the page saves there goes away with it. See `components/trying/`. */
const trials = (globalThis as { pageTrials?: Map<string, ReturnType<typeof copyOf>> }).pageTrials ??= new Map();
/** In milliseconds. Every try is over long before. */
const trialTime = 300_000;

async function trialOf(trial: string, store: string, person: Person) {
  const key = `${person.id} ${trial} ${store}`, known = trials.get(key);
  if (known) return (await known).place;
  const copy = copyOf(store);
  trials.set(key, copy);
  setTimeout(() => {
    trials.delete(key);
    void copy.then(({ drop }) => drop()).catch(error => console.error("The copy of a database could not be removed.", error));
  }, trialTime).unref();
  return (await copy).place;
}

/** Runs a function as this person may. In a `trial` a copy takes the place of its database, and the real one stays as it is. */
async function executeFor(fn: Fn, key: Key, person: Person, read: ReadSource, { scheduled = false, trial, looks = false }: { scheduled?: boolean; trial?: string; looks?: boolean } = {}) {
  const { store, perPerson, title } = fn, right = rightOfFunction(fn, person);
  if (store && !right) throw new Error(notAnyMore);
  // Somebody could otherwise write down what a function reads as another person, or what their page reads and gives it as input, and read it themselves later.
  const readOnly = looks || right !== "change" || fn.owner !== person.id && (perPerson || !scheduled && key.input !== fn.input);
  const place = !store ? undefined : trial ? await trialOf(trial, store, person) : placeOf(store);
  const order = { input: JSON.parse(key.input), last: lastAnswer(key)?.answer ?? undefined, scheduled: scheduled && !(readOnly && store), viewer: perPerson ? whoOf(person) : undefined, store: place, readOnly, by: { through: title } };
  return execute(trial ? { ...fn, store: null } : fn, order, read);
}

/** Runs it and keeps what it answers. While it does so already, it waits for that. */
function runOnce(fn: Fn, key: Key, scheduled: boolean, person: Person, read: ReadSource) {
  const name = JSON.stringify({ ...key, scheduled });
  const goes = running.get(name);
  if (goes) return goes;
  const began = new Date();
  const run = executeFor(fn, key, person, read, { scheduled })
    .then(answer => ({ answer, at: new Date(), error: null, ...scheduled && saysNow(answer) }), (error: Error) => ({ error: error.message }))
    .then(result => {
      // While it ran, somebody saved something that it may not have seen.
      const set = { ...result, ranAt: new Date(savedAt(fn) >= began.getTime() ? 0 : Date.now()), ...scheduled && { plannedAt: began } };
      db().insert(functionAnswer).values({ ...key, ...set }).onConflictDoUpdate({ target: [functionAnswer.function, functionAnswer.input, functionAnswer.person], set }).run();
      forgetOld(fn, key);
    })
    .finally(() => running.delete(name));
  running.set(name, run);
  return run;
}

/** What a function answers now, for the assistant that looks at it. Nothing is written for that, so one that writes each time gives what it said last. */
async function lookAt(fn: Fn, input: unknown, viewer: Person, read: ReadSource) {
  if (!fn.store) return (await runFunction(fn, input, viewer, read)).answer;
  const key = keyOf(fn, input, viewer);
  return executeFor(fn, key, viewer, read, { looks: true }).catch((error: Error) => {
    const last = error.message.includes(refusals.readOnly) ? lastAnswer(key)?.answer : undefined;
    if (last === undefined || last === null) throw error;
    return last;
  });
}

const keyOf = ({ id, perPerson }: Fn, input: unknown, viewer: Person): Key => ({ function: id, input: named(input), person: perPerson ? viewer.id : everyone });

/** The answer of a function, and when it gave it. It runs only when its last run is long enough ago, or before what somebody saved. In a `trial` it runs each time, and nothing is kept. */
export async function runFunction(fn: Fn, input: unknown, viewer: Person, read: ReadSource, trial?: string | null) {
  const key = keyOf(fn, input, viewer);
  // What it answered before is no more for everybody than what it answers now.
  if (fn.store && !rightOfFunction(fn, viewer)) throw new UIDataError(notAnyMore, 403);
  if (trial && fn.store) {
    const answer = await executeFor(fn, key, viewer, read, { trial }).catch((error: Error) => { throw new UIDataError(error.message, 502); });
    return { at: Date.now(), answer };
  }
  const isOld = (ranAt = lastAnswer(key)?.ranAt.getTime() ?? 0) => Date.now() - ranAt >= pace || savedAt(fn) >= ranAt;
  // The first can be a run that began before somebody saved.
  for (let runs = 0; runs < 2 && isOld(); runs++) await runOnce(fn, key, false, viewer, read);
  const { answer, at, error } = lastAnswer(key)!;
  if (error !== null) throw new UIDataError(error, 502);
  return { at: at!.getTime(), answer };
}

/** Gives what a person entered in a page to the `save` of a function, and returns what that says. In one store this goes one after the other. */
export async function saveWith(fn: Fn, input: unknown, viewer: Person, trial?: string | null) {
  const { saves, store } = fn;
  if (!saves || !store) throw new UIDataError("This function saves nothing. Give it a `save`.");
  // Once it is its turn, because meanwhile somebody can have taken the right away, or the database.
  const saving = (place: () => Place | Promise<Place>, kept: string | null) => async () => {
    if (rightOfFunction(fn, viewer) !== "change") throw new UIDataError(notAnyMore, 403);
    return save({ ...fn, store: kept }, input, whoOf(viewer), await place());
  };
  return (trial ? inTurn(`${trial} ${store}`, saving(() => trialOf(trial, store, viewer), null)) : saveInTurn(store, saving(() => placeOf(store), store)))
    .catch((error: Error) => { throw error instanceof UIDataError ? error : new UIDataError(error.message); });
}

/** Gives a function what came in from outside. Whoever calls it does that in turn. */
export async function receive(fn: Fn, what: unknown, at: Date, person: Person) {
  if (rightOfFunction(fn, person) !== "change") throw new Error(notAnyMore);
  await receiveAt(placeOf(fn.store!), fn, what, at, person);
}
const receiveAt = (place: Place, fn: Written, what: unknown, at: Date, person: Person) => save(fn, what, whoOf(person), place, "keep", at.getTime());

const notAnyMore = "Whoever made this page may not use its database any more. The owner of the database can share it with them again, under Data in the menu of a page that uses it, or under Databases.";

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

type Written = Pick<Fn, "title" | "code" | "perPerson" | "timeZone" | "saves" | "receives" | "store">;

/** Runs a function for its answer. */
const execute = async (...run: Parameters<typeof executed>) => (await executed(...run)).answer;

/** The same, with the queries whose rows nothing limits. */
async function executed(fn: Written, order: Pick<Order, "input" | "scheduled" | "viewer" | "store" | "readOnly" | "by"> & { last?: unknown }, read: ReadSource) {
  const { answer, endless } = await inside(fn, order, read);
  if (answer === undefined || answer === null) throw new Error("It gave no answer. Return an object.");
  return { answer, endless };
}

/** Runs its `save`, or its `receive` for what `arrived`. Both may say nothing. */
const save = async (fn: Written, input: unknown, viewer: Who, store: Place, save: Order["save"] = "keep", arrived?: number) =>
  (await inside(fn, { input, viewer, store, save, arrived, scheduled: false, by: { person: viewer.id, name: viewer.name, through: fn.title } }, () => Promise.reject(new Error("`save` gets no data.")))).answer;

/** In the program for it, which ends the run itself after its time. */
async function inside({ code, perPerson, timeZone, saves, receives, store }: Written, order: Omit<Order, "code" | "last" | "network" | "seconds" | "remembers"> & { last?: unknown }, read: ReadSource) {
  const report = await inProgram({ last: undefined, ...order, remembers: saves !== null || receives !== null, code, network: network(), seconds }, {
    timeZone, seconds: seconds + 5,
    find: async (source, query) => readsData({ code, perPerson }) ? read(source, query).then(value => ({ value }), (error: Error) => ({ error: error.message })) : { error: perPerson ? `Write \`data.${source}\` where it reads it.` : `To read \`data.${source}\`, set perPerson. Then it runs for each person apart.` },
  });
  if (report.wrote && store) changedNow(store);
  return report;
}
