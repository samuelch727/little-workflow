import { randomBytes } from "node:crypto";
import { and, asc, count, desc, eq, inArray, max, sql } from "drizzle-orm";
import type { InputDraft, Shortcut } from "../agents/assistant/inputs.ts";
import { hashOf, seal, unseal } from "./built-apps/seal.ts";
import { db } from "./db.ts";
import type { Viewer } from "./page-access.ts";
import { Refused } from "./refused.ts";
import { arrival, dataInput, page, pageFunction, pageVersion } from "./schema.ts";

// The inputs of a person, and what came into them. `arrivals.ts` gives that to their pages.

export type Row = typeof dataInput.$inferSelect;
/** How it stands. The assistant reads this too, so it has no address. */
export type DataInput = Pick<Row, "id" | "name" | "from" | "steps"> & {
  shortcut?: Shortcut;
  /** Its address works. */
  on: boolean;
  /** The page that takes what comes. */
  page?: { id: string; title: string };
  /** How many came in the last days, and how many of them wait for a page that can read them. */
  came: number; waits: number;
  at?: string;
  /** Why the last of those waits. Undefined while no page takes any. */
  problem?: string;
  /** What came last, in words for its card. A long part is cut. */
  last?: Record<string, string>;
};

/** How many the assistant sees, and tries a new function with. */
const samples = 20;

export function makeInput(person: Viewer, { input, name, from, steps, shortcut }: InputDraft) {
  const set = { name, from, steps, shortcut: shortcut ?? null };
  if (input) db().update(dataInput).set(set).where(eq(dataInput.id, ownInput(person, input).id)).run();
  const id = input ?? `in_${randomBytes(6).toString("hex")}`;
  if (!input) db().insert(dataInput).values({ id, person: person.id, createdAt: new Date(), ...set, ...newKey(id) }).run();
  return stateOf(ownInput(person, id));
}

const find = (person: Viewer, id: string) => db().select().from(dataInput).where(and(eq(dataInput.id, id), eq(dataInput.person, person.id))).get();

/** Undefined when this person has no such input. */
export function inputFor(person: Viewer, id: string) {
  const found = find(person, id);
  return found && stateOf(found);
}

export function ownInput(person: Viewer, id: string) {
  const found = find(person, id);
  if (!found) throw new Refused(404, `There is no input ${id}.`);
  return found;
}

/** The page that takes what comes into it, as that page is now, and its function for that. So a changed page keeps the address. */
export function takerOf({ id, person }: Row) {
  return db().select({ fn: pageFunction, page: { id: page.id, title: pageVersion.title } }).from(pageFunction).innerJoin(pageVersion, sql`instr(${pageVersion.source}, ${pageFunction.id}) > 0`).innerJoin(page, eq(page.id, pageVersion.page))
    .where(and(sql`${pageFunction.receives} ->> '$.input' = ${id}`, eq(page.owner, person), eq(pageFunction.owner, person), isNewest)).orderBy(desc(pageVersion.at)).limit(1).get();
}
/** Each page as it was saved last. */
export const isNewest = sql`${pageVersion.version} = (select max(version) from page_version as each where each.page = ${page.id})`;

export function stateOf(input: Row): DataInput {
  const { id, name, from, steps, shortcut, key } = input, page = takerOf(input)?.page;
  const here = eq(arrival.input, id), waiting = and(here, eq(arrival.taken, false));
  const { came, at } = db().select({ came: count(), at: max(arrival.at) }).from(arrival).where(here).get()!;
  const { waits } = db().select({ waits: count() }).from(arrival).where(waiting).get()!;
  const last = db().select({ what: arrival.what }).from(arrival).where(here).orderBy(desc(arrival.at)).limit(1).get()?.what;
  const stuck = db().select({ problem: arrival.problem }).from(arrival).where(waiting).orderBy(desc(arrival.at)).limit(1).get();
  return { id, name, from, steps, ...shortcut && { shortcut }, on: key !== null, ...page && { page }, came, waits, ...at && { at: at.toISOString() }, ...stuck?.problem && { problem: stuck.problem }, ...last && { last: inWords(last) } };
}

const inWords = (what: Record<string, unknown>) => Object.fromEntries(Object.entries(what).slice(0, 50).map(([name, value]) => [name, (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 500)]));

export const listInputs = (person: Viewer) => db().select().from(dataInput).where(eq(dataInput.person, person.id)).orderBy(desc(dataInput.createdAt)).all().map(stateOf);

/** Those that come to these functions. */
export const inputsOf = (functions: string[]) => db().select({ input: dataInput }).from(dataInput).innerJoin(pageFunction, sql`${pageFunction.receives} ->> '$.input' = ${dataInput.id}`).where(inArray(pageFunction.id, functions)).all().map(({ input }) => input);

/** Once no page takes what comes into them, nobody sees it any more. */
export function forgetInputs(inputs: Row[]) {
  for (const input of inputs) if (!takerOf(input)) db().delete(dataInput).where(eq(dataInput.id, input.id)).run();
}

/** The last ones that came, the oldest first. */
export const cameInto = (id: string) => db().select().from(arrival).where(eq(arrival.input, id)).orderBy(desc(arrival.at)).limit(samples).all().reverse();

function newKey(id: string) {
  const key = randomBytes(24).toString("base64url");
  return { key: hashOf(key), sealed: seal(key, id) };
}

/** Where it arrives, for its person alone. Undefined while it is off, or when the app has another secret than when it was made. */
export function addressOf(person: Viewer, id: string) {
  const { sealed } = ownInput(person, id), key = sealed === null ? undefined : unseal<string>(sealed, id);
  return { path: key && `/api/arrivals/${key}` };
}

/** The address before stops working. */
export function renewAddress(person: Viewer, id: string) {
  db().update(dataInput).set(newKey(id)).where(eq(dataInput.id, ownInput(person, id).id)).run();
  return addressOf(person, id);
}

export const switchOff = (person: Viewer, id: string) => void db().update(dataInput).set({ key: null, sealed: null }).where(eq(dataInput.id, ownInput(person, id).id)).run();

export const waitingIn = (id: string) => db().select().from(arrival).where(and(eq(arrival.input, id), eq(arrival.taken, false))).orderBy(asc(arrival.at)).all();
