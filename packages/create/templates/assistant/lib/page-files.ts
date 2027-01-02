import { UIDataError } from "@little-ui/ai-sdk";
import { Zip, ZipPassThrough } from "fflate";
import { and, count, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { functionsIn } from "../agents/assistant/live.ts";
import { db } from "./db.ts";
import { documentKind, documentType, endingOf, type DocumentKind } from "./document-kinds.ts";
import { dropFiles, keepFile, readFileOf } from "./file-store.ts";
import { findFunction, runFunction, type Fn } from "./functions.ts";
import { isWebP, sizeOfPicture } from "./office/picture.ts";
import { mayOpen, type Viewer } from "./page-access.ts";
import { fileIds, isFileId, kindOfFile, type FileRef } from "./page-file-refs.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { functionAnswer, page, pageFile, pageFunction, pageStore, pageVersion, user } from "./schema.ts";
import { readFor } from "./sources.ts";
import { inTurn, rightOf, rightOfFunction, workOn } from "./stores.ts";

// The photos and other files that people put into the forms of a page. Each page has its own, in a folder of its own, and
// no list of the app shows them: not Documents, not Databases, not the search. They are there where the page shows them,
// and in its menu for its owner. The database of the page only names them.

type Kept = typeof pageFile.$inferSelect;

/** In milliseconds. One that was never sent goes after a week, and one that nothing names any more after two, because an earlier copy of the database can still name it. */
const day = 86_400_000, unsentDays = 7, lostDays = 14;

const gone = () => new Refused(404, "This file is not here any more, or the page doesn't show it to you.");
const refOf = ({ id, name, type, size }: Kept): FileRef => ({ id, name, type, size });
const find = (id: string) => isFileId(id) ? db().select().from(pageFile).where(eq(pageFile.id, id)).get() : undefined;

/** What a file is, by what is in it. Only what is known is ever shown in a page. */
function typeOf(name: string, data: Uint8Array) {
  const text = (from: number, to: number) => String.fromCharCode(...data.subarray(from, to));
  if (isWebP(data)) return { type: "image/webp", endings: ["webp"] };
  if (text(0, 5) === "%PDF-") return { type: "application/pdf", endings: ["pdf"] };
  try { const { mediaType } = sizeOfPicture(data); return { type: mediaType, endings: mediaType === "image/jpeg" ? ["jpg", "jpeg"] : [mediaType.slice(6)] }; } catch { /* It is no picture. */ }
  if (["word", "sheet", "slides"].includes(documentKind(name) ?? "") && text(0, 2) === "PK") return { type: documentType(name) };
  if (/^(?:txt|csv|tsv|md|markdown|json|xml|log)$/u.test(endingOf(name)) && !data.includes(0)) return { type: "text/plain" };
  return { type: "application/octet-stream" };
}

/** Keeps what somebody picked in a form, until they send that. The same one can come twice, when the first answer got lost. */
export async function putFile(viewer: Viewer, id: string, { page: from, name: given }: { page: string; name: string }, read: () => Promise<Uint8Array>): Promise<FileRef> {
  if (!isFileId(id)) throw new Refused(400, "This is no id of a file.");
  if (!db().select({ id: page.id }).from(page).where(and(eq(page.id, from), mayOpen(viewer))).get()) throw new Refused(404, "This page is not here any more, or it is not shared with you.");
  const data = await read();
  if (!data.length) throw new Refused(400, "This file is empty.");
  const there = () => { const known = find(id); if (known && (known.person !== viewer.id || known.page !== from)) throw new Refused(409, "There is such a file already."); return known && refOf(known); };
  const known = there();
  if (known) return known;
  const clean = given.replace(/[\\/\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim().slice(-150) || "File", { type, endings } = typeOf(clean, data);
  const name = !endings || endings.includes(endingOf(clean)) ? clean : `${clean}.${endings[0]}`;
  const row = { id, page: from, store: null, person: viewer.id, name, type, size: data.length, file: await keepFile(data, `pages/${from}`), at: new Date(), lostAt: null };
  try { if (db().insert(pageFile).values(row).onConflictDoNothing().run().changes) return refOf(row); } catch (error) { await dropFiles([row.file]); throw error; }
  // It came twice at once, and the other was first.
  await dropFiles([row.file]);
  return there()!;
}

/** Whether this person may open a file: they put it there, they may read the whole database, or a page shows it to them now. */
async function mayOpenFile(viewer: Person, { id, person, store }: Kept) {
  if (person === viewer.id) return true;
  if (!store) return false;
  if (rightOf(viewer, store) || viewer.role === "admin" && db().select({ id: pageStore.id }).from(pageStore).where(and(eq(pageStore.id, store), isNull(pageStore.owner))).get()) return true;
  // What a page shows is what its function answers this person. An answer only says something about a file when nobody gave the id to the function.
  const shown = db().select({ fn: functionAnswer.function, input: functionAnswer.input }).from(functionAnswer).innerJoin(pageFunction, eq(pageFunction.id, functionAnswer.function))
    .where(and(eq(pageFunction.store, store), inArray(functionAnswer.person, [viewer.id, ""]), sql`instr(${functionAnswer.answer}, ${id}) > 0`, sql`instr(${functionAnswer.input}, ${id}) = 0`)).orderBy(desc(functionAnswer.ranAt)).all();
  for (const { fn: name, input } of shown) {
    const fn = findFunction(viewer, name);
    if (!fn || !rightOfFunction(fn, viewer)) continue;
    // It runs again when that is some seconds ago, or when somebody saved something meanwhile.
    const now = await runFunction(fn, JSON.parse(input), viewer, readFor(viewer)).catch(() => undefined);
    if (now && JSON.stringify(now.answer).includes(id)) return true;
  }
  return false;
}

/** A file, for a person who may open it. What is in it comes from `bytes`. */
export async function openFile(viewer: Person, id: string): Promise<FileRef & { kind?: DocumentKind; bytes: () => Promise<Uint8Array<ArrayBuffer>> }> {
  const found = find(id);
  if (!found || !await mayOpenFile(viewer, found)) throw gone();
  return { ...refOf(found), kind: kindOfFile(found), bytes: async () => { const data = await readFileOf(found.file); if (!data) throw gone(); return data; } };
}

/**
 * The files that somebody sends with a form. They put them into this page themselves, or the page shows them one already.
 * `save` gets what the app knows of each, and not what the browser says. They belong to the database before it names them, so
 * that none is taken for one that was never sent when the app stops in between. After a refusal nothing names them, and they go like a lost one.
 */
export async function takeFiles(viewer: Person, input: unknown, { id: fn, store }: Fn) {
  const ids = fileIds(JSON.stringify(input)), refs = new Map<string, FileRef>();
  for (const id of ids) {
    const found = find(id), isNew = found?.store === null && found.person === viewer.id;
    const ok = found && (isNew ? db().select({ page: pageVersion.page }).from(pageVersion).where(and(eq(pageVersion.page, found.page ?? ""), sql`instr(${pageVersion.source}, ${fn}) > 0`)).limit(1).get()
      : found.store === store && await mayOpenFile(viewer, found));
    if (!ok) throw new UIDataError("A file in it is not here any more. Take it out and add it again.");
    refs.set(id, refOf(found));
  }
  if (!ids.length) return input;
  db().update(pageFile).set({ store, lostAt: null }).where(inArray(pageFile.id, ids)).run();
  // What else the form says of a file stays, such as a line under a photo. A list can also come as text, as it goes into the database.
  const known = (_: string, value: unknown): unknown => {
    if (typeof value === "string" && /^\s*[[{]/u.test(value) && fileIds(value).length) try { return JSON.stringify(JSON.parse(value), known); } catch { return value; }
    return value !== null && typeof value === "object" && "id" in value && refs.has(value.id as string) ? { ...value, ...refs.get(value.id as string) } : value;
  };
  return JSON.parse(JSON.stringify(input, known)) as unknown;
}

/** Refuses to name a file in a database that it doesn't belong to. Nobody could open it from there, and it would go with the other one. */
export function onlyOwnFiles(store: string, statements: string[]) {
  const ids = fileIds(statements.join("\n")), other = ids.length ? db().select({ name: pageFile.name }).from(pageFile).where(and(inArray(pageFile.id, ids), or(isNull(pageFile.store), ne(pageFile.store, store)))).limit(1).get() : undefined;
  if (other) throw new Refused(400, `"${other.name}" belongs to another database, and a file can't be in two. Leave the rows with files where they are, and let the page go on using that database.`);
}

// What the owner of a page sees of all its uploads, in its menu.

/** One of them, with who put it there. */
export type Uploaded = FileRef & { by: string | null; at: string };

const inPage = (id: string) => and(eq(pageFile.page, id), isNotNull(pageFile.store), isNull(pageFile.lostAt));
export const countUploads = (id: string) => db().select({ count: count() }).from(pageFile).where(inPage(id)).get()!.count;

/** Everything that people put into a page and that is still there, the newest first. It is for the owner, as far as they may read where it is named. */
async function allIn(viewer: Viewer, id: string) {
  const mine = db().select({ id: page.id }).from(page).where(and(eq(page.id, id), eq(page.owner, viewer.id))).get();
  if (!mine) throw new Refused(404, "Only the owner of a page sees all its uploads.");
  const stores = db().selectDistinct({ store: pageFile.store }).from(pageFile).where(inPage(id)).all().flatMap(({ store }) => store && rightOf(viewer, store) ? store : []);
  // Somebody can have removed a row since it looked last. A Postgres that doesn't answer now keeps nobody from the files.
  for (const store of stores) await tidyStore(store).catch(() => {});
  return db().select({ kept: pageFile, by: user.name }).from(pageFile).leftJoin(user, eq(user.id, pageFile.person)).where(and(inPage(id), inArray(pageFile.store, stores))).orderBy(desc(pageFile.at)).all();
}

export const uploadsOf = async (viewer: Viewer, id: string): Promise<Uploaded[]> => (await allIn(viewer, id)).map(({ kept, by }) => ({ ...refOf(kept), by, at: kept.at.toISOString() }));

/** In bytes. The format has room for no more. */
const mostInZip = 4_000_000_000;

/** All of them in one file, one after the other, so the app never has more than one in its hands. */
export async function zipOfUploads(viewer: Viewer, id: string): Promise<{ name: string; data: ReadableStream<Uint8Array> }> {
  const all = await allIn(viewer, id), { title } = db().select({ title: pageVersion.title }).from(pageVersion).where(eq(pageVersion.page, id)).orderBy(desc(pageVersion.version)).limit(1).get()!;
  if (all.reduce((sum, { kept: { size } }) => sum + size, 0) > mostInZip) throw new Refused(413, "Together they are too large for one file. Open those that you need, and take them along one at a time.");
  const taken = new Set<string>(), names = all.map(({ kept: { name } }) => {
    const end = name.lastIndexOf("."), [title, ending] = end > 0 ? [name.slice(0, end), name.slice(end)] : [name, ""];
    let free = name;
    for (let count = 2; taken.has(free.toLowerCase()); count++) free = `${title} (${count})${ending}`;
    taken.add(free.toLowerCase());
    return free;
  });
  let at = 0, zip: Zip;
  const data = new ReadableStream<Uint8Array>({
    start(controller) { zip = new Zip((error, chunk, final) => { if (error) return controller.error(error); controller.enqueue(chunk); if (final) controller.close(); }); },
    async pull() {
      const next = all[at];
      if (!next) return zip.end();
      const bytes = await readFileOf(next.kept.file), part = new ZipPassThrough(names[at++]!);
      part.mtime = next.kept.at;
      zip.add(part);
      // Photos and PDFs are packed already.
      part.push(bytes ?? new Uint8Array(), true);
    },
  });
  return { name: `${title}.zip`, data };
}

// What nobody needs any more.

const drop = async (files: Kept[]) => {
  if (!files.length) return;
  // What the storage did not delete is tried again the next time.
  const left = new Set(await dropFiles(files.map(({ file }) => file)));
  db().delete(pageFile).where(inArray(pageFile.id, files.filter(({ file }) => !left.has(file)).map(({ id }) => id))).run();
};

/** Notes which files of a database no row names any more, or no page is there for. They go some time later, and come back to life when a row names them again. */
const tidyStore = (store: string, now = new Date()) => inTurn(store, async () => {
  const named = new Set(await workOn<string[]>(store, { does: "files" })), pages = pagesWith(store);
  const all = db().select().from(pageFile).where(eq(pageFile.store, store)).all();
  const isLost = ({ id, page }: Kept) => !named.has(id) || page === null && !pages.length;
  const change = (files: Kept[], set: Partial<Kept>) => { for (let at = 0; at < files.length; at += 500) db().update(pageFile).set(set).where(inArray(pageFile.id, files.slice(at, at + 500).map(({ id }) => id))).run(); };
  change(all.filter(file => isLost(file) && !file.lostAt), { lostAt: now });
  change(all.filter(file => !isLost(file) && file.lostAt), { lostAt: null });
  // Another page can have the same database, such as one that takes the place of the first.
  if (pages.length) change(all.filter(({ page }) => page === null), { page: pages[0]! });
  await drop(all.filter(file => isLost(file) && file.lostAt && now.getTime() - file.lostAt.getTime() > lostDays * day));
});

/** The pages that use a database in their newest version. */
function pagesWith(store: string) {
  const functions = new Set(db().select({ id: pageFunction.id }).from(pageFunction).where(eq(pageFunction.store, store)).all().map(({ id }) => id));
  const newest = db().select({ page: pageVersion.page, source: pageVersion.source }).from(pageVersion).where(sql`${pageVersion.version} = (select max(version) from page_version as each where each.page = ${pageVersion.page})`).all();
  return newest.filter(({ source }) => functionsIn(source).some(id => functions.has(id))).map(({ page }) => page);
}

/** Once a day, for all of them. `schedules.ts` asks for it. */
export async function tidyFiles(now = new Date()) {
  await drop(db().select().from(pageFile).where(and(isNull(pageFile.store), or(isNull(pageFile.person), lt(pageFile.at, new Date(now.getTime() - unsentDays * day))))).all());
  for (const { store } of db().selectDistinct({ store: pageFile.store }).from(pageFile).where(isNotNull(pageFile.store)).all()) await tidyStore(store!, now).catch(error => console.error(`The files of the database ${store} could not be tidied.`, error));
}
