import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, like, or, type SQL } from "drizzle-orm";
import { assistant as assistantName } from "./brand.ts";
import { db } from "./db.ts";
import { becomesOf, documentKind, documentType, endingOf, kinds, mostBytes, notHere, titleOf, type DocumentKind } from "./document-kinds.ts";
import { mistakesInText } from "./drawings.ts";
import { dropFiles, keepFile, readFileOf } from "./file-store.ts";
import { changedSheet, type SheetState } from "./live/sheet.ts";
import { changeWorkbook, errorsIn, newWorkbook, sheetText, workbookOfCsv } from "./office/calculate.ts";
import { markdownChanges, pdfChanges, sheetChanges, slideChanges, wordChanges, type NewDocument } from "./office/checks.ts";
import { changeMarkdown, markdownText, readText, writeText } from "./office/markdown.ts";
import type { Picture } from "./office/package.ts";
import { changePdf, countPages, makePdf, pdfText } from "./office/pdf.ts";
import { isWebP, sizeOfPicture } from "./office/picture.ts";
import { withHeights, Workbook } from "./office/sheet.ts";
import { changeSlides, makeSlides, slidesText } from "./office/slides.ts";
import { Unreadable } from "./office/unreadable.ts";
import { changeWord, makeWord, plainWord, wordMarkdown, wordText } from "./office/word.ts";
import { mayOpen, sharedWith, shareWith, type Shared, type SharedForm, type Viewer } from "./page-access.ts";
import { fileIds } from "./page-file-refs.ts";
import { openFile } from "./page-files.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { roomOf, whileClosed, type Rewrite } from "./rooms.ts";
import { document, documentPicture, documentVersion, user } from "./schema.ts";

/** A document, for one person who may open it. What is in it comes from `fileOf`. */
export type Document = {
  id: string;
  /** With its ending. `title` is without. */
  name: string;
  title: string;
  kind: DocumentKind;
  url: string;
  version: number;
  size: number;
  createdAt: string;
  updatedAt: string;
  shared: Shared;
  /** Whoever can open it can also change it. */
  open: boolean;
  owner: { id: string; name: string; team: string; me: boolean };
  mayChange: boolean;
  /** Who changed it last. */
  by: string;
  /** Those that are kept, the newest first. Only for a person who may change it. */
  versions: { version: number; at: string; by: string }[];
};

const gone = () => new Refused(404, "This document is not here any more, or it is not shared with you.");
/** What is saved in one go. After that the next save is a version of its own. */
const stretch = 15 * 60_000;

export function findDocument(viewer: Viewer, id: string): Document | undefined {
  const found = db().select({ document, owner: user }).from(document).innerJoin(user, eq(user.id, document.owner)).where(and(eq(document.id, id), mayOpen(viewer, document))).get();
  if (!found) return;
  const { document: { name, everyone, open, createdAt }, owner: { id: owner, name: ownerName, team } } = found, me = owner === viewer.id, mayChange = me || open;
  const saved = db().select({ version: documentVersion.version, at: documentVersion.at, assistant: documentVersion.assistant, person: user.name, size: documentVersion.size })
    .from(documentVersion).leftJoin(user, eq(user.id, documentVersion.person)).where(eq(documentVersion.document, id)).orderBy(desc(documentVersion.version)).all();
  const versions = saved.map(({ version, at, assistant, person }) => ({ version, at: at.toISOString(), by: assistant ? assistantName : person ?? "Somebody" }));
  const [newest] = versions;
  if (!newest) return;
  return {
    id, name, title: titleOf(name), kind: documentKind(name)!, url: documentAddress(id), version: newest.version, size: saved[0]!.size, createdAt: createdAt.toISOString(), updatedAt: newest.at,
    shared: sharedWith(viewer, document, { id, owner, everyone }), open, owner: { id: owner, name: ownerName, team, me }, mayChange, by: newest.by, versions: mayChange ? versions : [],
  };
}
export const documentAddress = (id: string) => `/documents/${id}`;

/** Every document this person may open, the one that changed last first. `search` is for words in its name or in it. */
export function listDocuments(viewer: Viewer, search = ""): Document[] {
  const words = search.trim().split(/\s+/u).filter(Boolean).map(word => `%${word.replace(/[%_]/gu, "")}%`);
  const found = db().select({ id: document.id }).from(document).innerJoin(user, eq(user.id, document.owner))
    .where(and(mayOpen(viewer, document), ...words.map(word => or(like(document.name, word), like(document.words, word), like(user.name, word))))).all();
  return found.map(({ id }) => findDocument(viewer, id)!).filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The file itself, in its newest version or in an earlier one. */
export async function fileOf(viewer: Viewer, id: string, version?: number) {
  const found = findDocument(viewer, id);
  if (!found || version !== undefined && version !== found.version && !found.mayChange) throw gone();
  const kept = db().select({ file: documentVersion.file }).from(documentVersion).where(and(eq(documentVersion.document, id), eq(documentVersion.version, version ?? found.version))).get();
  const data = kept && await readFileOf(kept.file);
  if (!data) throw new Refused(404, "This version is not kept any more.");
  return { document: found, data, mediaType: documentType(found.name) };
}

function mine(viewer: Viewer, id: string, { owner = false } = {}) {
  const found = findDocument(viewer, id);
  if (!found) throw gone();
  if (owner ? !found.owner.me : !found.mayChange) throw new Refused(403, `Only ${found.owner.name} can change this. Make a copy to change it.`);
  return found;
}

/** What went wrong in a file, in words for whoever sent it. */
export async function reading<Result>(work: () => Result | Promise<Result>): Promise<Result> {
  try { return await work(); } catch (error) { if (error instanceof Unreadable) throw new Refused(400, error.message); throw error; }
}

/** Says no to a file that isn't what its name says. */
async function look(kind: DocumentKind, data: Uint8Array) {
  if (kind === "markdown" && data.includes(0)) throw new Unreadable("This is not a text.");
  if (kind === "word") wordText(data, 1, 1);
  else if (kind === "sheet") new Workbook(data);
  else if (kind === "slides") slidesText(data, 1);
  else if (kind === "pdf") await countPages(data);
  else if (kind === "picture") sizeOfPicture(data);
}

/** Enough to find it by. A file that can't be read can still be kept. */
async function wordsOf(kind: DocumentKind, data: Uint8Array) {
  try {
    const text = kind === "word" ? wordMarkdown(data) : kind === "sheet" ? sheetText(data, { most: 200_000 }) : kind === "slides" ? slidesText(data) : kind === "markdown" ? readText(data) : kind === "pdf" ? await pdfText(data, { most: 200_000 }) : "";
    return text.slice(0, 200_000);
  } catch { return ""; }
}

/** The id of a document that comes from one place, such as a file of a message. Asked for twice, it is the same document. */
export function documentFrom(viewer: Viewer, source: string) {
  const hash = createHash("sha256").update(JSON.stringify([viewer.id, source])).digest("hex");
  return hash.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
}

type NewPicture = typeof documentPicture.$inferInsert;
async function add(viewer: Viewer, name: string, data: Uint8Array, { id = randomUUID(), pictures = [], assistant = false }: { id?: string; pictures?: NewPicture[]; assistant?: boolean } = {}): Promise<Document> {
  const at = new Date(), words = await wordsOf(documentKind(name)!, data), file = await keepFile(data);
  db().transaction(tx => {
    tx.insert(document).values({ id, owner: viewer.id, name, words, createdAt: at }).run();
    tx.insert(documentVersion).values({ document: id, version: 1, file, size: data.length, person: viewer.id, assistant, begun: at, at }).run();
    if (pictures.length) tx.insert(documentPicture).values(pictures).run();
  });
  return findDocument(viewer, id)!;
}

/** Keeps a file that somebody uploaded. A table becomes a workbook, and a text a Word document. With a `source` it is kept once. */
export async function uploadDocument(viewer: Viewer, name: string, data: Uint8Array, source?: string): Promise<Document> {
  const id = source === undefined ? randomUUID() : documentFrom(viewer, source), known = source !== undefined && findDocument(viewer, id);
  if (known) return known;
  const no = notHere(name);
  if (no) throw new Refused(415, no);
  checkSize(data);
  const made = becomesOf(name), title = name.slice(0, name.lastIndexOf(".")) || name;
  return reading(async () => {
    if (made === "xlsx") return add(viewer, `${title}.xlsx`, workbookOfCsv(textOf(data), title), { id });
    if (made === "docx") return add(viewer, `${title}.docx`, endingOf(name) === "txt" ? plainWord(textOf(data)) : makeWord({ markdown: textOf(data) }), { id });
    await look(documentKind(name)!, data);
    return add(viewer, name, data, { id });
  });
}
/** Keeps a workbook that this app wrote. The assistant asked for it. */
export const makeDocumentOf = (viewer: Viewer, name: string, data: Uint8Array) => add(viewer, named(name, endingOf(name)), data, { assistant: true });
function checkSize({ length }: Uint8Array) { if (length > mostBytes) throw new Refused(413, `It is too large. A document can have ${mostBytes / 1_000_000} MB.`); }

/** Excel still writes tables in the letters of the country it runs in. */
function textOf(data: Uint8Array) {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { /* It is an older one. */ }
  const foreign = data.reduce((sum, byte) => sum + (byte > 0x80 ? 1 : 0), 0) / data.length;
  return new TextDecoder(foreign > 0.15 ? "big5" : "windows-1252").decode(data);
}

/** `from` is the version that they had, so nobody writes over what somebody else did meanwhile. One that stands `apart` leaves the one before it in the list. `again` is for several people at once, who save together. */
type Saving = { from: number; assistant?: boolean; apart?: boolean; again?: boolean };
/** Saves what somebody changed, and says its version. */
export const saveDocument = async (viewer: Viewer, id: string, data: Uint8Array, saving: Saving) => write(viewer, mine(viewer, id).kind, id, data, saving, () => mine(viewer, id));
/** Saves what is in a room. Whether somebody may change the document was asked when their change came in, and what they did until then stays. */
export const saveTogether = async (viewer: Viewer, id: string, data: Uint8Array, saving: Saving) => {
  const found = db().select({ name: document.name }).from(document).where(eq(document.id, id)).get();
  if (!found) throw gone();
  return write(viewer, documentKind(found.name)!, id, data, saving);
};
/** `may` throws when they can't change it any more. To read a large file takes a while, so it is asked again at the end. */
async function write(viewer: Viewer, kind: DocumentKind, id: string, data: Uint8Array, { from, assistant = false, apart = assistant, again = false }: Saving, may = () => {}): Promise<number> {
  checkSize(data);
  if (!assistant) await reading(() => look(kind, data));
  const words = await wordsOf(kind, data), file = await keepFile(data), at = new Date();
  const replaced = attempt(() => db().transaction(tx => {
    may();
    const last = tx.select({ version: documentVersion.version, person: documentVersion.person, assistant: documentVersion.assistant, begun: documentVersion.begun, file: documentVersion.file }).from(documentVersion)
      .where(eq(documentVersion.document, id)).orderBy(desc(documentVersion.version)).limit(1).get();
    if (!last) throw gone();
    if (last.version !== from) throw new Refused(409, "Somebody else changed this in the meantime.");
    // The first version of a file stays as it came. The assistant's own first words are no version yet.
    const same = last.assistant === assistant && (again || last.person === viewer.id) && (assistant || last.version > 1);
    // What people change while the assistant still writes it belongs to its first version.
    const draft = last.assistant && tx.select({ written: document.written }).from(document).where(eq(document.id, id)).get()!.written !== null;
    const goesOn = !apart && (same || draft) && at.getTime() - last.begun.getTime() < stretch;
    if (goesOn) tx.delete(documentVersion).where(and(eq(documentVersion.document, id), eq(documentVersion.version, last.version))).run();
    tx.insert(documentVersion).values({ document: id, version: last.version + 1, file, size: data.length, person: viewer.id, assistant: assistant || goesOn && draft, begun: goesOn ? last.begun : at, at }).run();
    tx.update(document).set({ words }).where(eq(document.id, id)).run();
    return goesOn ? [last.file] : [];
  }), () => void dropFiles([file]));
  await dropFiles(replaced);
  return from + 1;
}

function attempt<Result>(work: () => Result, undo: () => void) { try { return work(); } catch (error) { undo(); throw error; } }

/** Makes something else of the whole file. People who have it open see the change where they are. One that is not `apart` goes on with the version before it. */
export async function rewrite(viewer: Viewer, id: string, make: Rewrite, { assistant = false, apart = true } = {}): Promise<Document> {
  const may = () => void mine(viewer, id);
  may();
  // Somebody can open or close it at any moment, and then it goes the other way.
  for (let done = false; !done;) {
    const room = await roomOf(id);
    done = room ? await room.put(make, (data, from) => saveTogether(viewer, id, data, { from, assistant, apart }), may, assistant)
      : await whileClosed(id, async () => { const { document: { version }, data } = await fileOf(viewer, id); await saveDocument(viewer, id, await make(data), { from: version, assistant, apart }); });
  }
  return findDocument(viewer, id)!;
}

/** Makes an earlier version the newest one. Nothing is lost: the ones after it stay. */
export async function bringBackDocument(viewer: Viewer, id: string, version: number) {
  const { data } = await fileOf(viewer, id, version);
  return rewrite(viewer, id, () => data);
}
/** Puts another file in its place. `from` is the version that the person had. */
export async function replaceDocument(viewer: Viewer, id: string, data: Uint8Array, from: number) {
  if (await whileClosed(id, () => saveDocument(viewer, id, data, { from }))) return findDocument(viewer, id)!;
  checkSize(data);
  await reading(() => look(mine(viewer, id).kind, data));
  return rewrite(viewer, id, () => data);
}

export async function changeDetails(viewer: Viewer, id: string, { name, shared, open }: { name?: string; shared?: SharedForm; open?: boolean }) {
  const ask = () => mine(viewer, id, { owner: shared !== undefined || open !== undefined }), { shared: before } = ask(), room = await roomOf(id);
  // Somebody new would get what was taken out since the room began. So they get a new one, which begins with the file.
  const anew = shared && room?.room.at && isMore(before, shared);
  if (anew) while (!room.isSaved) await room.saveNow();
  // From here on nothing comes in between.
  const found = ask();
  const set = { ...name !== undefined && { name: named(name, endingOf(found.name)) }, ...open !== undefined && { open } };
  if (Object.keys(set).length) db().update(document).set(set).where(eq(document.id, id)).run();
  if (shared) {
    shareWith(document, { id, owner: viewer.id }, shared);
    room?.check();
    if (anew) room.startAnew();
  }
  return findDocument(viewer, id)!;
}

/** Whether it lets in somebody who was not in it. */
const isMore = (before: Shared, { everyone, teams, people }: SharedForm) => !before.everyone
  && (everyone || teams.some(team => !before.teams.includes(team)) || people.some(person => !before.people.some(({ id }) => id === person)));

export async function deleteDocument(viewer: Viewer, id: string) {
  mine(viewer, id, { owner: true });
  await forget(eq(document.id, id));
}
/** For a person who leaves. */
export const forgetDocumentsOf = (person: string) => forget(eq(document.owner, person));
async function forget(which: SQL) {
  const files = db().select({ id: document.id, file: documentVersion.file }).from(documentVersion).innerJoin(document, eq(document.id, documentVersion.document)).where(which).all();
  const pictures = db().select({ file: documentPicture.file }).from(documentPicture).innerJoin(document, eq(document.id, documentPicture.document)).where(which).all();
  db().delete(document).where(which).run();
  for (const id of new Set(files.map(({ id }) => id))) (await roomOf(id))?.forget();
  await dropFiles([...files, ...pictures].map(({ file }) => file));
}

// A markdown document names its pictures by their address here. Whoever may open the document sees them.

const pictureAddress = (document: string, id: string) => `/api/documents/${document}/pictures/${id}`;
const pictureLinks = /\/api\/documents\/([\da-f-]{36})\/pictures\/([\da-f-]{36})/gu;

/** Keeps a picture for a markdown document, and gives the address to put in it. */
export async function addPicture(viewer: Viewer, id: string, data: Uint8Array) {
  if (mine(viewer, id).kind !== "markdown") throw new Refused(400, "Only a markdown document keeps its pictures beside it.");
  checkSize(data);
  return reading(() => keepPicture(id)(data));
}
/** `into` collects them for a document that isn't there yet. */
const keepPicture = (document: string, into?: NewPicture[]) => async (data: Uint8Array) => {
  const { mediaType } = sizeOfPicture(data), id = randomUUID(), picture = { id, document, file: await keepFile(data), mediaType, createdAt: new Date() };
  if (into) into.push(picture);
  else db().insert(documentPicture).values(picture).run();
  return pictureAddress(document, id);
};
const noPicture = () => new Refused(404, "This picture is not here any more.");
export function findPicture(viewer: Viewer, id: string, picture: string) {
  const kept = findDocument(viewer, id) && db().select().from(documentPicture).where(and(eq(documentPicture.document, id), eq(documentPicture.id, picture))).get();
  if (!kept) throw noPicture();
  return kept;
}
export async function pictureOf(viewer: Viewer, id: string, picture: string) {
  const { file, mediaType } = findPicture(viewer, id, picture), data = await readFileOf(file);
  if (!data) throw noPicture();
  return { data, mediaType };
}
/** The markdown with its pictures in other places, for a copy, or for a file that somebody takes along. */
async function movePictures<Bytes extends Uint8Array>(viewer: Viewer, bytes: Bytes, to: (picture: { data: Uint8Array; mediaType: string }) => string | Promise<string>) {
  const text = readText(bytes), addresses = new Map<string, string>();
  for (const [address, document, id] of text.matchAll(pictureLinks)) {
    const picture = addresses.has(address) ? undefined : await pictureOf(viewer, document!, id!).catch(() => undefined);
    if (picture) addresses.set(address, await to(picture));
  }
  return addresses.size ? writeText(text.replace(pictureLinks, address => addresses.get(address) ?? address)) as Bytes : bytes;
}
/** The file as somebody takes it along. A markdown file has its pictures in it then. */
export async function downloadOf(viewer: Viewer, id: string, version?: number) {
  const file = await fileOf(viewer, id, version);
  if (file.document.kind !== "markdown") return file;
  return { ...file, data: await movePictures(viewer, file.data, ({ data, mediaType }) => `data:${mediaType};base64,${Buffer.from(data).toString("base64")}`) };
}

/** A name always has the ending that says what is in it. */
const named = (name: string, ending: string) => {
  const clean = name.replace(/[\\/\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim() || "Untitled";
  return endingOf(clean) === ending ? clean : `${clean}.${ending}`;
};

// What the assistant does with a document. It works on the same file as the person, with the changes in `office/`.

/** The assistant can write an id, or the address that a message had. */
const idOf = (text: string) => /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/u.exec(text)?.[0] ?? text;
/** What it means with that: a document, or a file that somebody put into a page. */
export async function meant(viewer: Person, text: string): Promise<{ document: { name: string; kind?: DocumentKind }; data: Uint8Array; mediaType: string }> {
  const [file] = fileIds(text);
  if (!file) return fileOf(viewer, idOf(text));
  const { bytes, type, ...document } = await openFile(viewer, file);
  return { document, data: await bytes(), mediaType: type };
}
/** The pictures and PDFs that changes name by their ids, read before the work begins. */
export async function others(viewer: Person, changes: unknown) {
  const ids = new Set<string>(), look = (value: unknown, key = "") => {
    if (typeof value === "string") { if (/^(?:picture|append|document)$/u.test(key)) ids.add(value); }
    else if (value && typeof value === "object") for (const [name, each] of Object.entries(value)) look(each, name);
  };
  look(changes);
  const files = new Map(await Promise.all([...ids].map(async id => [id, await meant(viewer, id).catch(error => { if (error instanceof Refused) return undefined; throw error; })] as const)));
  const find = (text: string, wanted: DocumentKind) => {
    const file = files.get(text);
    if (!file) throw new Unreadable(`There is no document or file "${text}". Give the id of one, which find_documents has, or the database of a page.`);
    if (file.document.kind !== wanted) throw new Unreadable(`"${file.document.name}" is not a ${wanted === "pdf" ? "PDF" : "picture"}.`);
    return file;
  };
  return { kindOf: (text: string) => files.get(text)?.document.kind, picture: (text: string): Picture => find(text, "picture"), pdf: (text: string) => find(text, "pdf").data };
}

export type Part = { from?: number; to?: number; sheet?: string; range?: string; slide?: number; pages?: string };
const most = 40_000;

/** A document in words, or a file that somebody put into a page. */
export const readDocument = (viewer: Person, id: string, part: Part = {}) => reading(async () => {
  const [file] = fileIds(id);
  if (file) {
    const { name, kind, type, size, bytes } = await openFile(viewer, file);
    return { file, name, ...await inWords(kind ?? (type === "text/plain" ? "text" : undefined), await bytes(), size, part) };
  }
  const { document: { id: known, name, kind, version, updatedAt, by, mayChange, owner, size }, data } = await fileOf(viewer, idOf(id));
  return { document: known, name, version, changed: `${updatedAt} by ${by}`, ...!mayChange && { note: `Only ${owner.name} can change it. The person can have a copy.` }, ...await inWords(kind, data, size, part) };
});

async function inWords(kind: DocumentKind | "text" | undefined, data: Uint8Array, size: number, { from = 1, to, sheet, range, slide, pages }: Part): Promise<{ text: string; errors?: unknown[] }> {
  if (kind === "word" || kind === "markdown") {
    const text = (kind === "word" ? wordText : markdownText)(data, from, to);
    if (text.length <= most) return { text };
    const cut = text.slice(0, most), last = Number([...cut.matchAll(/^(\d+)(?: \(.*?\))?: /gmu)].at(-1)?.[1] ?? from);
    return { text: `${cut.slice(0, cut.lastIndexOf("\n"))}\n(It goes on. Read the rest with from: ${last}.)` };
  }
  if (kind === "text") {
    const lines = new TextDecoder().decode(data).split(/\r?\n/u).slice(from - 1, to);
    let length = 0, count = 0;
    while (count < lines.length && (length += lines[count]!.length + 1) <= most) count++;
    return { text: count === lines.length ? lines.join("\n") : `${lines.slice(0, count || 1).join("\n").slice(0, most)}\n(It goes on. Read the rest with from: ${from + (count || 1)}.)` };
  }
  if (kind === "sheet") return { text: sheetText(data, { sheet, range, most }), ...problems(data) };
  if (kind === "slides") {
    const text = slidesText(data, slide);
    return { text: text.length <= most ? text : `${text.slice(0, most)}\n(It goes on. Read one slide at a time with \`slide\`.)` };
  }
  if (kind === "pdf") return { text: await pdfText(data, { pages, most }) };
  if (!kind) throw new Unreadable("This kind of file can't be read here. The person can download it from the page.");
  const look = "To see what is in it, call look with its id.";
  if (isWebP(data)) return { text: `A picture, ${Math.round(size / 1000)} KB. ${look} It is a WebP, which can't go into a document.` };
  const { width, height } = sizeOfPicture(data);
  return { text: `A picture of ${width} by ${height} pixels, ${Math.round(size / 1000)} KB. ${look} You can also put it into a document.` };
}
const problems = (data: Uint8Array) => { const errors = errorsIn(data); return errors.length ? { errors: errors.slice(0, 20) } : {}; };
/** What the assistant should correct: a formula in a workbook, or a drawing in a text. */
export async function mistakes(viewer: Viewer, { id, kind }: Document) {
  if (kind !== "sheet" && kind !== "markdown") return {};
  const { data } = await fileOf(viewer, id);
  if (kind === "sheet") return problems(data);
  const errors = await mistakesInText(readText(data));
  return errors.length ? { errors } : {};
}

async function apply(viewer: Person, kind: DocumentKind, data: Uint8Array, changes: unknown[], keep: (picture: Uint8Array) => Promise<string>): Promise<Uint8Array> {
  const { picture, pdf } = await others(viewer, changes);
  switch (kind) {
    case "word": return changeWord(data, wordChanges(changes), picture);
    case "sheet": return changeWorkbook(data, withHeights(sheetChanges(changes)), picture);
    case "slides": return changeSlides(data, slideChanges(changes), picture);
    case "markdown": {
      const asked = markdownChanges(changes), links = new Map<string, string>();
      for (const change of asked) if ("picture" in change && change.picture !== undefined) links.set(change.picture, await keep(picture(change.picture).data));
      return changeMarkdown(data, asked, name => `![](${links.get(name)})`);
    }
    case "pdf": return changePdf(data, pdfChanges(changes), { picture, pdf });
    case "picture": throw new Unreadable("A picture can't be changed here.");
  }
}

/** Makes all the changes, or none. One that is not `apart` belongs to what the assistant did just before. */
export const changeDocument = (viewer: Person, id: string, changes: unknown[], { apart = true } = {}) => reading(async () => {
  const known = idOf(id), { kind } = mine(viewer, known);
  const make: Rewrite = data => apply(viewer, kind, data, changes, keepPicture(known));
  if (kind === "sheet") {
    const asked = withHeights(sheetChanges(changes)), { picture } = await others(viewer, changes);
    make.live = (state, version) => changedSheet(state as SheetState, asked, version, picture);
  }
  const document = await rewrite(viewer, known, make, { assistant: true, apart });
  return { document, ...await mistakes(viewer, document) };
});

/** A new document from what the assistant wrote, or a blank one for a person who begins. */
export const makeDocument = (viewer: Person, { name, word, markdown, sheets, slides, look, pdf, copy, changes = [] }: NewDocument, { assistant = false, id = randomUUID() as string } = {}) => reading(async () => {
  const given = [word, markdown, sheets, slides, pdf, copy].filter(each => each !== undefined);
  if (given.length !== 1) throw new Unreadable("Give one of word, markdown, sheets, slides, pdf or copy.");
  const more = await others(viewer, { slides, pdf }), from = copy === undefined ? undefined : await meant(viewer, copy);
  const kind = word ? "word" : markdown !== undefined ? "markdown" : sheets ? "sheet" : slides ? "slides" : pdf ? "pdf" : from!.document.kind;
  if (!kind) throw new Unreadable(`"${from!.document.name}" can't be a document here.`);
  let data = from ? from.data : word ? makeWord(word) : markdown !== undefined ? writeText(markdown) : sheets ? newWorkbook(sheets) : slides ? makeSlides({ slides, look }, more.picture)
    : await makePdf(pdf!.map(({ document, pages }) => more.kindOf(document) === "picture" ? { picture: more.picture(document) } : { pdf: more.pdf(document), pages }));
  const pictures: NewPicture[] = [], keep = keepPicture(id, pictures);
  if (from && kind === "markdown") data = await movePictures(viewer, data, ({ data }) => keep(data));
  if (changes.length) data = await apply(viewer, kind, data, changes, keep);
  const made = await add(viewer, named(name, from ? endingOf(from.document.name) : kinds[kind].ending), data, { id, pictures, assistant });
  return { document: made, ...await mistakes(viewer, made) };
});
