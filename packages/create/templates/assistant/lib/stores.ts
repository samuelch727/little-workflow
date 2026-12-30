import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { and, eq, inArray } from "drizzle-orm";
import { functionsIn } from "../agents/assistant/live.ts";
import { dataFolder, db } from "./db.ts";
import { pageFunction, pageStore, pageVersion } from "./schema.ts";

// What the functions of the pages keep. Each has a SQLite file of its own beside the app's database. The app never reads
// what is in one: only the program that runs a function opens it, and it opens no other. See `function-runner.ts`.
// `turbopackIgnore` keeps the build from packing the whole project because of these paths.

const folder = join(dataFolder, "pages");

/** The file of a store. A function that runs for each person apart also has one for each person. */
export const storeFile = (store: string, person = "") => join(/* turbopackIgnore: true */ folder, `${store}${person && `-${person}`}.sqlite`);

/** This person's store with that name. It is there once a function with it was kept. */
export function storeNamed(owner: string, name: string) {
  const known = db().select().from(pageStore).where(and(eq(pageStore.owner, owner), eq(pageStore.name, name))).get();
  const id = known?.id ?? `st_${randomBytes(6).toString("hex")}`;
  return { id, keep: () => void db().insert(pageStore).values({ id, owner, name }).onConflictDoNothing().run() };
}

export const storeName = (id: string) => db().select({ name: pageStore.name }).from(pageStore).where(eq(pageStore.id, id)).get()?.name;

/** In bytes. */
export function sizeOf(file: string) {
  return ["", "-wal"].reduce((total, end) => total + (statSync(/* turbopackIgnore: true */ file + end, { throwIfNoEntry: false })?.size ?? 0), 0);
}

/** A copy of a store to try a function on, so one that does something wrong takes nothing away. */
export async function tryOut(file: string) {
  mkdirSync(/* turbopackIgnore: true */ folder, { recursive: true });
  const copy = `${file}.${randomBytes(4).toString("hex")}`;
  if (existsSync(/* turbopackIgnore: true */ file)) {
    const real = new DatabaseSync(file, { timeout: 5000 });
    await backup(real, copy).finally(() => real.close());
  }
  return {
    file: copy,
    /** What the first function kept while it was tried is where the store begins. */
    begin: () => { if (!existsSync(/* turbopackIgnore: true */ file)) renameSync(copy, file); },
    drop: () => remove([copy]),
  };
}

/** Deletes the stores that no page has a function for any more, out of those that these functions use. */
export function forgetStores(functions: string[]) {
  const stores = db().selectDistinct({ id: pageFunction.store }).from(pageFunction).where(inArray(pageFunction.id, functions)).all().flatMap(({ id }) => id ?? []);
  const used = new Set(db().select({ source: pageVersion.source }).from(pageVersion).all().flatMap(({ source }) => functionsIn(source)));
  for (const store of stores) {
    if (db().select({ id: pageFunction.id }).from(pageFunction).where(eq(pageFunction.store, store)).all().some(({ id }) => used.has(id))) continue;
    db().delete(pageStore).where(eq(pageStore.id, store)).run();
    remove(filesOf(name => name.startsWith(store)));
  }
}

/** What functions kept for one person apart. */
export const forgetPerson = (person: string) => remove(filesOf(name => name.includes(`-${person}.sqlite`)));

const filesOf = (which: (name: string) => boolean) => existsSync(/* turbopackIgnore: true */ folder)
  ? readdirSync(/* turbopackIgnore: true */ folder).filter(which).map(name => join(/* turbopackIgnore: true */ folder, name)) : [];
const remove = (files: string[]) => files.forEach(file => ["", "-wal", "-shm", "-journal"].forEach(end => rmSync(/* turbopackIgnore: true */ file + end, { force: true })));
