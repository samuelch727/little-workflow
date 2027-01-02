import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { functionsIn } from "../agents/assistant/live.ts";
import { dataFolder, db } from "./db.ts";
import { dropFiles } from "./file-store.ts";
import type { Place, Work } from "./function-runner.ts";
import { oneByOne } from "./one-by-one.ts";
import { mayOpen, type Viewer } from "./page-access.ts";
import { copyDatabase, countAgain, dropDatabase, makeDatabase, placeIn, postgresAddress, type InPostgres } from "./postgres.ts";
import { inProgram } from "./programs.ts";
import { page, pageFile, pageFunction, pageStore, pageVersion, share, user } from "./schema.ts";

// The databases of the pages. Each is a SQLite file of its own beside the app's database, or a database in a Postgres of
// yours, as `postgres.ts` says. It stays what it began as. The app never reads what is in one: only the program in
// `function-runner.ts` opens it, and it opens no other. What people do with a whole database is in `databases.ts`.
// `turbopackIgnore` keeps the build from packing the whole project because of these paths.

const folder = join(dataFolder, "pages");

/** The file of a store. */
export const storeFile = (store: string) => join(/* turbopackIgnore: true */ folder, `${store}.sqlite`);
/** What the app knows of one that is in a Postgres. */
export const inPostgres = (store: string) => db().select({ postgres: pageStore.postgres }).from(pageStore).where(eq(pageStore.id, store)).get()?.postgres ?? undefined;
export function placeOf(store: string): Place {
  const there = inPostgres(store);
  return there ? placeIn(there) : storeFile(store);
}

/** What a person's assistant may do with a store: everything, or only read. Undefined means nothing. */
export type Right = "change" | "read";

export function rightOf(viewer: Viewer, store: string): Right | undefined {
  const found = db().select({ owner: pageStore.owner, open: pageStore.open }).from(pageStore).where(and(eq(pageStore.id, store), mayOpen(viewer, pageStore))).get();
  return found && (found.owner === viewer.id || found.open ? "change" : "read");
}

/**
 * What a function may do with its store. It goes by the person whose assistant wrote it, now and not then. Once they are
 * removed it goes by whoever uses it, and goes on for everybody when the store was left behind too.
 */
export function rightOfFunction({ owner, store }: { owner: string | null; store: string | null }, viewer: Viewer): Right | undefined {
  const found = store && db().select({ owner: pageStore.owner }).from(pageStore).where(eq(pageStore.id, store)).get();
  if (!found) return;
  if (!owner && !found.owner) return "change";
  const writer = owner ? db().select({ id: user.id, team: user.team }).from(user).where(eq(user.id, owner)).get() : viewer;
  return writer && rightOf(writer, store);
}

type Named = { id: string; known: boolean; right: Right; owner: string; name: string };

/** The store that a person's assistant means: their own with that name, or one that somebody shares with them, also by its id. Else a new one. It is there once a function with it was kept, and not before. */
export function storeNamed(writer: Viewer, name: string): Named {
  const found = db().select().from(pageStore).where(and(mayOpen(writer, pageStore), sql`(${pageStore.id} = ${name} or ${pageStore.name} = ${name})`)).all();
  const known = found.find(({ owner }) => owner === writer.id) ?? found[0];
  if (known && known.owner !== writer.id && found.length > 1) throw new Error(`Several databases have the name "${name}". Give the id of one: find_databases has them.`);
  const id = known?.id ?? `st_${randomBytes(6).toString("hex")}`;
  return { id, known: known !== undefined, right: known ? rightOf(writer, id)! : "change", owner: writer.id, name };
}

export const storeName = (id: string) => db().select({ name: pageStore.name }).from(pageStore).where(eq(pageStore.id, id)).get()?.name;

const stats = (file: string) => ["", "-wal"].flatMap(end => statSync(/* turbopackIgnore: true */ file + end, { throwIfNoEntry: false }) ?? []);
/** In bytes. */
export const sizeOf = (store: string) => stats(storeFile(store)).reduce((total, { size }) => total + size, 0);
/** When something was written there last. */
export const changedAt = (store: string) => new Date(Math.max(0, ...stats(storeFile(store)).filter(({ size }) => size > 0).map(({ mtimeMs }) => mtimeMs)));
/** A file knows by itself when it changed, and the app remembers it for the others. */
export const changedNow = (store: string) => void db().update(pageStore).set({ changedAt: new Date() }).where(and(eq(pageStore.id, store), isNotNull(pageStore.postgres))).run();

/** Has a program do something with a whole store. Large ones take their time. */
export async function workOn<Answer>(store: string, work: Work, { timeZone = null, seconds = 60 }: { timeZone?: string | null; seconds?: number } = {}) {
  const { answer, wrote } = await inProgram({ store: placeOf(store), work }, { timeZone, seconds });
  if (wrote) changedNow(store);
  return answer as Answer;
}

/** In one store, what people save goes one after the other, and so does everything else that changes it. */
export const inTurn = oneByOne("storesInTurn");

/** Where a function is tried, so one that does something wrong takes nothing away. */
export type Trial = {
  place: Place;
  /** An empty one of the same kind, for the examples of what a page saves. */
  empty: () => Promise<Trial>;
  /** After something in it was taken back. */
  again: () => Promise<unknown>;
  /** What the first function kept while it was tried is where the store begins. False when it is there already. */
  keep: () => boolean;
  drop: () => Promise<void>;
};

export const tryOut = (store: Named): Promise<Trial> => (store.known ? inPostgres(store.id) : postgresAddress()) ? tryInPostgres(store) : tryOnCopy(store);

const begin = ({ id, owner, name }: Named, postgres?: InPostgres) => void db().insert(pageStore).values({ id, owner, name, postgres, changedAt: postgres && new Date() }).onConflictDoNothing().run();

/** A copy of a store, for the assistant to use its page in. While a Postgres makes one, nobody saves anything there. */
export const copyOf = (store: string): Promise<Pick<Trial, "place" | "drop">> => {
  const there = inPostgres(store);
  return there ? inTurn(store, () => copyDatabase(there)) : copyOfFile(store);
};

const forTry = /(?:\.sqlite|^examples)\.[\da-f]{8}$/u;
/** The files that something is tried in now, of one store or of all. */
const triesIn = (store = "") => (existsSync(/* turbopackIgnore: true */ folder) ? readdirSync(/* turbopackIgnore: true */ folder) : []).filter(name => name.startsWith(store) && forTry.test(name)).map(name => join(folder, name));
/** In milliseconds. One that nobody wrote in for so long was left behind when the app stopped. */
const oldTry = 15 * 60_000;

/** Without a store it is an empty one. */
async function copyOfFile(store?: string) {
  mkdirSync(/* turbopackIgnore: true */ folder, { recursive: true });
  const file = store && storeFile(store), copy = `${file ?? join(folder, "examples")}.${randomBytes(4).toString("hex")}`;
  if (file && existsSync(/* turbopackIgnore: true */ file)) {
    const real = new DatabaseSync(file, { timeout: 5000 });
    await backup(real, copy).finally(() => real.close());
  }
  return { place: copy, drop: async () => remove([copy]) };
}

async function tryOnCopy(store?: Named): Promise<Trial> {
  const { place, drop } = await copyOfFile(store?.id);
  return {
    place, drop,
    empty: () => tryOnCopy(),
    again: async () => {},
    keep: () => {
      if (!store) return false;
      begin(store);
      const file = storeFile(store.id);
      if (existsSync(/* turbopackIgnore: true */ file)) return false;
      renameSync(place, file);
      return true;
    },
  };
}

/** In a Postgres a function is tried in the real one, and all that it does is taken back. A copy would take longer, and everybody else there would wait for it. */
async function tryInPostgres(store?: Named): Promise<Trial> {
  const known = store?.known ? inPostgres(store.id) : undefined, there = known ?? await makeDatabase(store?.name ?? "try");
  let stays = known !== undefined;
  return {
    place: placeIn(there, stays),
    empty: () => tryInPostgres(),
    again: () => countAgain(there),
    keep: () => {
      if (!store || stays) return false;
      begin(store, there);
      return stays = true;
    },
    drop: async () => { if (!stays) await dropDatabase(there); },
  };
}

/** Deletes a store with all its copies, and the files that it names. */
export async function forgetStore(store: string) {
  const there = inPostgres(store);
  if (there) await dropDatabase(there);
  const files = db().select({ file: pageFile.file }).from(pageFile).where(eq(pageFile.store, store)).all();
  const left = await dropFiles(files.map(({ file }) => file));
  // They are nobody's then, and go the next time that the app tidies up.
  if (left.length) db().update(pageFile).set({ store: null, person: null }).where(inArray(pageFile.file, left)).run();
  db().delete(pageStore).where(eq(pageStore.id, store)).run();
  remove([storeFile(store), ...triesIn(store)]);
  rmSync(/* turbopackIgnore: true */ copiesIn(store), { recursive: true, force: true });
}

/** For a person who leaves. What others have too stays: a database that was shared, and one behind a page of somebody else. */
export function forgetStoresOf(person: string) {
  const mine = db().select({ id: pageStore.id, everyone: pageStore.everyone }).from(pageStore).where(eq(pageStore.owner, person)).all();
  if (!mine.length) return;
  const shared = new Set(db().select({ store: share.store }).from(share).where(isNotNull(share.store)).all().map(({ store }) => store));
  const shown = new Set(db().select({ source: pageVersion.source }).from(pageVersion).innerJoin(page, eq(page.id, pageVersion.page)).where(ne(page.owner, person)).all().flatMap(({ source }) => functionsIn(source)));
  const used = new Set(db().select({ id: pageFunction.id, store: pageFunction.store }).from(pageFunction).where(isNotNull(pageFunction.store)).all().flatMap(({ id, store }) => shown.has(id) ? store! : []));
  // Nobody waits for it. One whose Postgres doesn't answer now is the admins' afterwards.
  for (const { id, everyone } of mine) if (!everyone && !shared.has(id) && !used.has(id)) void inTurn(id, () => forgetStore(id)).catch(error => console.error(`The database ${id} could not be deleted.`, error));
}

const remove = (files: string[]) => files.forEach(file => ["", "-wal", "-shm", "-journal"].forEach(end => rmSync(/* turbopackIgnore: true */ file + end, { force: true })));

// The copies of the files. One that changed gets a copy each day, and one before somebody changes much of it at once. A
// Postgres has copies of its own: whoever runs the server makes them, and Neon can go back to any moment of the last days.

const copiesIn = (store: string) => join(folder, "copies", store);
const ending = ".sqlite.gz";
/** Of each day before today the last copy is kept, for so many days on which there was one. */
const days = 14;

/** The newest first. The name of a copy is its moment. */
export function copiesOf(store: string) {
  const names = existsSync(/* turbopackIgnore: true */ copiesIn(store)) ? readdirSync(/* turbopackIgnore: true */ copiesIn(store)).filter(name => name.endsWith(ending)) : [];
  return names.map(name => name.slice(0, -ending.length)).sort().reverse().map(copy => ({ copy, at: copy.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/u, "T$1:$2:$3.$4Z") }));
}
export const copyFile = (store: string, copy: string) => join(/* turbopackIgnore: true */ copiesIn(store), `${copy}${ending}`);

export async function keepCopy(store: string, now = new Date()) {
  if (inPostgres(store)) return;
  await workOn(store, { does: "copy", to: copyFile(store, now.toISOString().replace(/[:.]/gu, "-")) }, { seconds: 600 });
  const today = now.toDateString(), seen = new Set<string>();
  for (const { copy, at } of copiesOf(store)) {
    const day = new Date(at).toDateString();
    if (day === today) continue;
    if (seen.has(day) || seen.size === days) rmSync(copyFile(store, copy), { force: true });
    seen.add(day);
  }
}

/** A copy of each store that changed since its last one, once a day. What was left behind of a try goes. `schedules.ts` asks for it. */
export async function keepCopies(now = new Date()) {
  remove(triesIn().filter(file => stats(file).every(({ mtimeMs }) => Date.now() - mtimeMs > oldTry)));
  for (const { id } of db().select({ id: pageStore.id }).from(pageStore).where(isNull(pageStore.postgres)).all()) {
    const [last] = copiesOf(id), changed = changedAt(id);
    if (!changed.getTime() || last && (new Date(last.at).toDateString() === now.toDateString() || new Date(last.at) >= changed)) continue;
    await keepCopy(id, now).catch(error => console.error(`No copy of the database ${id} could be made.`, error));
  }
}
