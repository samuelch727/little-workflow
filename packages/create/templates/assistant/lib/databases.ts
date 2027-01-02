import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, exists, isNotNull, isNull, ne, not, or, type SQL } from "drizzle-orm";
import { functionsIn } from "../agents/assistant/live.ts";
import { db } from "./db.ts";
import { mostBytes } from "./document-kinds.ts";
import { makeDocumentOf, meant as meantFile, reading, type Document } from "./documents.ts";
import { saveInTurn } from "./functions.ts";
import { tableOf } from "./office/table.ts";
import { onlyOwnFiles } from "./page-files.ts";
import { mayOpen, sharedWith, shareWith, type Shared, type SharedForm } from "./page-access.ts";
import type { Person } from "./people.ts";
import { hideFromOthers, postgresAddress, showToOthers } from "./postgres.ts";
import { Refused } from "./refused.ts";
import { allowed, page, pageFunction, pageStore, pageVersion, share, user } from "./schema.ts";
import type { By, Changed, Past, Row, Table } from "./store.ts";
import { changedAt, copiesOf, copyFile, forgetStore, keepCopy, inPostgres, sizeOf, workOn } from "./stores.ts";

// The databases behind the pages, for the people who share them and for their assistants. What is done here is done as
// the person who is signed in. The file of each, and who may use it, is in `stores.ts`.

/** A database, for one person who may read it. What is in it comes from `tablesOf` and `rowsOf`. */
export type Database = {
  id: string;
  /** What people call it. Pages and documents have a title too. */
  title: string;
  url: string;
  shared: Shared;
  /** Whoever can read it can also change it. */
  open: boolean;
  /** `me` is also true for an admin once its owner is not here any more. */
  owner: { name: string; me: boolean };
  mayChange: boolean;
  /** In bytes. One in a Postgres has none here. */
  size?: number;
  /** It is in a Postgres. For its owner it says whether another program has a login there. */
  postgres?: { shown?: boolean };
  updatedAt: string;
  /** The pages that use it, as far as this person can open them. */
  pages: { id: string; title: string }[];
  /** The newest first, for whoever can go back to one. */
  copies: { copy: string; at: string }[];
};

const gone = () => new Refused(404, "This database is not here any more, or it is not shared with you.");
const seenBy = (viewer: Person) => or(mayOpen(viewer, pageStore), viewer.role === "admin" ? isNull(pageStore.owner) : undefined);

export function findDatabase(viewer: Person, id: string, pages = pagesOf(viewer)): Database | undefined {
  const found = db().select({ store: pageStore, owner: user.name }).from(pageStore).leftJoin(user, eq(user.id, pageStore.owner)).where(and(eq(pageStore.id, id), seenBy(viewer))).get();
  if (!found) return;
  const { store: { name, everyone, open, owner, postgres, changedAt: changed }, owner: ownerName } = found, me = owner === viewer.id || owner === null && viewer.role === "admin";
  return {
    id, title: name, url: `/databases/${id}`, shared: sharedWith(viewer, pageStore, { id, owner, everyone }, me), open, owner: { name: ownerName ?? "Nobody", me }, mayChange: me || open,
    ...postgres ? { postgres: me ? { shown: postgres.shown ?? false } : {} } : { size: sizeOf(id) }, updatedAt: (changed ?? changedAt(id)).toISOString(), pages: pages.get(id) ?? [], copies: me ? copiesOf(id) : [],
  };
}

/** Every database this person may read, the one that changed last first. */
export function listDatabases(viewer: Person): Database[] {
  return listOf(viewer, db().select({ id: pageStore.id }).from(pageStore).where(seenBy(viewer)).all().map(({ id }) => id));
}

/**
 * The ones that stand under Databases: what people share on purpose, and what no page uses any more. What one page keeps
 * belongs to that page, and stands in its menu.
 */
export const looseDatabases = (viewer: Person) => listOf(viewer, loose(viewer));
export const hasLoose = (viewer: Person) => loose(viewer).length > 0;

function loose(viewer: Person) {
  const picked = or(isNull(pageStore.owner), ne(pageStore.owner, viewer.id), eq(pageStore.everyone, true), exists(db().select({ id: share.id }).from(share).where(eq(share.store, pageStore.id))))!;
  const those = (which: SQL) => db().select({ id: pageStore.id }).from(pageStore).where(and(seenBy(viewer), which)).all().map(({ id }) => id);
  const own = those(and(not(picked), eq(pageStore.paged, true))!), pages = own.length ? pagesOf(viewer) : undefined;
  return [...those(picked), ...own.filter(id => !pages!.has(id))];
}

function listOf(viewer: Person, ids: string[]) {
  const pages = ids.length ? pagesOf(viewer) : undefined;
  return ids.map(id => findDatabase(viewer, id, pages)!).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The pages that use each database, in their newest version. */
function pagesOf(viewer: Person) {
  const stores = new Map(db().select({ id: pageFunction.id, store: pageFunction.store }).from(pageFunction).where(isNotNull(pageFunction.store)).all().map(({ id, store }) => [id, store!]));
  const found = new Map<string, Database["pages"]>();
  if (!stores.size) return found;
  const seen = new Set<string>(), all = db().select({ id: page.id, title: pageVersion.title, source: pageVersion.source }).from(page).innerJoin(pageVersion, eq(pageVersion.page, page.id)).where(mayOpen(viewer)).orderBy(desc(pageVersion.version)).all();
  for (const { id, title, source } of all) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const store of new Set(functionsIn(source).flatMap(each => stores.get(each) ?? []))) found.set(store, [...found.get(store) ?? [], { id, title }]);
  }
  return found;
}

/** The assistant can write the id, or the name that the person says. */
function meant(viewer: Person, said: string) {
  const known = findDatabase(viewer, said);
  if (known) return known;
  const same = listDatabases(viewer).filter(({ title }) => title.toLowerCase() === said.trim().toLowerCase());
  if (same.length > 1) throw new Refused(400, `Several databases have the name "${said}". Give the id of one: ${same.map(({ id, owner }) => `${id} of ${owner.name}`).join(", ")}.`);
  if (!same[0]) throw new Refused(404, `There is no database "${said}" that this person may read. find_databases has those that are there. Somebody else's has to be shared with them first, under Data in the menu of its page.`);
  return same[0];
}

function mine(viewer: Person, id: string) {
  const found = findDatabase(viewer, id);
  if (!found) throw gone();
  if (!found.owner.me) throw new Refused(403, `Only ${found.owner.name} can do this.`);
  return found;
}

/** What goes wrong in a database is for whoever asked. */
const asked = <Result>(work: Promise<Result>) => work.catch((error: Error) => { throw error instanceof Refused ? error : new Refused(400, error.message); });

export const tablesOf = (viewer: Person, id: string) => asked(workOn<Table[]>(meant(viewer, id).id, { does: "tables" }));

export type Rows = { columns: string[]; rows: Row[]; count: number };
/** So many rows, or changes, come at a time. */
export const atATime = 50;
export const rowsOf = (viewer: Person, id: string, { table, search, from }: { table: string; search?: string; from?: number }) =>
  asked(workOn<Rows>(meant(viewer, id).id, { does: "rows", table, search, from, most: atATime }));
export const historyOf = (viewer: Person, id: string, { search, before }: { search?: string; before?: number }) =>
  asked(workOn<{ past: Past[]; more: boolean }>(meant(viewer, id).id, { does: "history", search, before, most: atATime }));

/** What the assistant learns of the databases: what is in each, and where it comes from. Of many, it reads one at a time. */
export async function describeDatabases(viewer: Person, only?: string) {
  const all = only ? [meant(viewer, only)] : listDatabases(viewer), few = all.length <= 6;
  const described = [];
  for (const { id, title, owner, mayChange, pages, postgres } of all) {
    // The others can be asked while the Postgres of one doesn't answer.
    const { tables, problem } = !few ? {} : await tablesOf(viewer, id).then(tables => ({ tables, problem: undefined }), (error: Error) => ({ tables: undefined, problem: error.message }));
    described.push({ database: id, name: title, sql: sqlOf(postgres), ...!owner.me && { owner: owner.name }, mayChange, ...pages.length && { pages }, problem, ...tables && { tables: tables.map(({ name, rows, columns }) => ({ table: name, rows, columns: columns.map(({ name, type, key }) => `${name} ${type}${key ? " primary key" : ""}`.trim()).join(", ") })) } });
  }
  return { databases: described, ...!only && { newOnes: sqlOf(postgresAddress()) }, ...!few && { note: "For the tables of one, give its id or its name as `database`." } };
}

const sqlOf = (postgres: unknown) => postgres ? "PostgreSQL" : "SQLite";

const bookOf = (name: string) => `${name.replace(/\.xlsx$/iu, "")}.xlsx`;

/** Answers a question in SQL. With `excel` the whole answer becomes a workbook, and the assistant gets only the first rows. */
export async function askDatabase(viewer: Person, id: string, { sql, excel, timeZone = null }: { sql: string; excel?: string; timeZone?: string | null }): Promise<{ document?: Document; rows: unknown; first?: Row[]; more?: boolean; note?: string }> {
  const { id: store } = meant(viewer, id);
  const answer = await asked(workOn<{ rows: Row[]; more?: boolean }>(store, { does: "ask", sql, ...excel ? { most: 5, characters: 4000 } : { most: 200, characters: 20_000 } }, { timeZone }));
  if (excel === undefined) return { ...answer, ...answer.more && { note: "There are more rows than these. Let the query count, add up or limit them, or put them all into a workbook with `excel`." } };
  const { data, counts } = await workbookOf(store, { sql, timeZone });
  const document: Document = await asked(makeDocumentOf(viewer, bookOf(excel), data));
  return { document, rows: counts[0], first: answer.rows };
}

async function workbookOf(store: string, { sql, timeZone }: { sql?: string; timeZone: string | null }) {
  const folder = join(tmpdir(), "database-files"), to = join(folder, `${randomUUID()}.xlsx`);
  mkdirSync(folder, { recursive: true });
  try {
    const { counts } = await asked(workOn<{ counts: number[] }>(store, { does: "excel", sql, to }, { timeZone, seconds: 600 }));
    if (sql !== undefined && (await stat(to)).size > mostBytes) throw new Refused(413, `It is too large. A document can have ${mostBytes / 1_000_000} MB. Ask for fewer rows or columns.`);
    return { data: new Uint8Array(await readFile(to)), counts };
  } finally { await rm(to, { force: true }); }
}

/** Every table of it as a workbook, and its history. */
export async function downloadDatabase(viewer: Person, id: string, timeZone: string | null) {
  const { id: store, title } = meant(viewer, id);
  return { name: bookOf(title), ...await workbookOf(store, { timeZone }) };
}

export type DatabaseChange = { what: string; statements: string[]; rows?: { document: string; sheet?: string } };
export type WhatChanges = { changes: Changed[]; counts: string };

type Wanted = { store: string; change: DatabaseChange; timeZone: string | null };
/** What people were asked, until they allow it. It is kept outside this file, because Next.js loads that more than once. */
const questions = (globalThis as { databaseQuestions?: Map<string, Wanted & { person: string; same: string }> }).databaseQuestions ??= new Map();
/** In milliseconds. The chat doesn't wait for so long. */
const waits = 600_000;

/** Says what a change would do, and does nothing. With `allow` it is done, once. */
export async function tryChange(viewer: Person, id: string, change: DatabaseChange, timeZone: string | null = null): Promise<WhatChanges & { allow: string }> {
  const wanted = { store: meant(viewer, id).id, change, timeZone }, { same, ...would } = await runChange(viewer, wanted);
  if (!would.changes.length) throw new Refused(400, "This would change nothing. Look again at what the statements ask for.");
  const allow = randomUUID();
  questions.set(allow, { ...wanted, person: viewer.id, same });
  setTimeout(() => questions.delete(allow), waits).unref();
  return { ...would, allow };
}

/** Does what the person was asked, if it still does the same. */
export async function allowChange(viewer: Person, allow: string): Promise<WhatChanges> {
  const question = questions.get(allow);
  if (question?.person !== viewer.id) throw new Refused(409, "This was done already, or it was too long ago. Look at what is there now, and ask again.");
  questions.delete(allow);
  const { store, change, same: expects } = question;
  return saveInTurn(store, async () => {
    await keepCopy(store);
    const { same: _, ...did } = await runChange(viewer, question, { keep: true, expects });
    db().insert(allowed).values({ tool: "change_database", what: { database: store, ...change }, person: viewer.id, at: new Date() }).run();
    return did;
  });
}

async function runChange(viewer: Person, { store, change: { what, statements, rows }, timeZone }: Wanted, { keep = false, expects }: { keep?: boolean; expects?: string } = {}) {
  const { title, mayChange, owner } = meant(viewer, store);
  if (!mayChange) throw new Refused(403, `This person may read "${title}" and not change it. ${owner.name} can let them, under Data in the menu of its page.`);
  onlyOwnFiles(store, statements);
  const excel = rows && await reading(async () => tableOf((await meantFile(viewer, rows.document)).data, rows.sheet));
  const by: By = { person: viewer.id, name: viewer.name, through: what };
  return asked(workOn<WhatChanges & { same: string }>(store, { does: "change", statements, excel, keep, expects, by }, { timeZone, seconds: 600 }));
}

/** Its name, and who can read or change it. */
export function changeDetails(viewer: Person, id: string, { name, shared, open }: { name?: string; shared?: SharedForm; open?: boolean }) {
  mine(viewer, id);
  const { owner } = db().select({ owner: pageStore.owner }).from(pageStore).where(eq(pageStore.id, id)).get()!;
  if (name !== undefined && owner !== null && db().select({ id: pageStore.id }).from(pageStore).where(and(eq(pageStore.owner, owner), eq(pageStore.name, name))).all().some(each => each.id !== id)) throw new Refused(409, `There is a database "${name}" already.`);
  if (name !== undefined || open !== undefined) db().update(pageStore).set({ name, open }).where(eq(pageStore.id, id)).run();
  if (shared) shareWith(pageStore, { id, owner }, shared);
  return findDatabase(viewer, id)!;
}

/** Puts an earlier copy in the place of what is there. That gets a copy first, so this can be taken back too. */
export async function goBack(viewer: Person, id: string, copy: string) {
  const known = mine(viewer, id).copies.find(each => each.copy === copy);
  if (!known) throw new Refused(404, "This copy is not kept any more.");
  await saveInTurn(id, async () => {
    await asked(keepCopy(id));
    await asked(workOn(id, { does: "go back", copy: copyFile(id, copy), at: known.at, by: { person: viewer.id, name: viewer.name, through: "Went back to a copy" } }, { seconds: 600 }));
  });
  return findDatabase(viewer, id)!;
}

/** All of it is gone then, with its history and its copies. */
export async function deleteDatabase(viewer: Person, id: string) {
  mine(viewer, id);
  await saveInTurn(id, () => asked(forgetStore(id)));
}

/** A login for another program, such as Power BI. It reads every table and the history, and changes nothing. The one from before stops working. */
export async function connectProgram(viewer: Person, id: string) {
  const there = mine(viewer, id) && inPostgres(id);
  if (!there) throw new Refused(400, "This database is a file on the app's computer, where no other program gets in.");
  const login = await asked(showToOthers(there));
  db().update(pageStore).set({ postgres: { ...there, shown: true } }).where(eq(pageStore.id, id)).run();
  return login;
}

export async function disconnectProgram(viewer: Person, id: string) {
  const there = mine(viewer, id) && inPostgres(id);
  if (!there?.shown) return;
  await asked(hideFromOthers(there));
  db().update(pageStore).set({ postgres: { ...there, shown: false } }).where(eq(pageStore.id, id)).run();
}
