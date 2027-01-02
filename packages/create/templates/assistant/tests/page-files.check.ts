import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { before, mock } from "node:test";
import { unzipSync } from "fflate";
import { documentCalls } from "../lib/document-tools.ts";
import { fileIds, fileNames, filesIn, kindOfFile, type FileRef } from "../lib/page-file-refs.ts";
import type { Uploaded } from "../lib/page-files.ts";
import type { Person } from "../lib/people.ts";
import { call, cookieOf, member, site } from "./app.ts";
import { signedIn } from "./browser.ts";

const { uiPages } = await import("@little-ui/react/chat");
const { takeFiles, tidyFiles } = await import("../lib/page-files.ts");
const { allowChange, tryChange } = await import("../lib/databases.ts");
const { findFunction } = await import("../lib/functions.ts");
const { listPeople } = await import("../lib/people.ts");
const pagesOf = uiPages("/api/ui");

let ada = "", tao = "", una = "", ivo = "";
before(async () => {
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Office" })).cookie;
  una = (await member(ada, "Una")).cookie;
  ivo = (await member(ada, "Ivo")).cookie;
});

const day = 86_400_000;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const pdf = Buffer.from("%PDF-1.7\n%%EOF\n");

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json() as any }; };
const ask = async (cookie: string, body: object) => (await json(call("POST", "/api/ui", { cookie, body }))).body as { value?: any; error?: string };
const run = async (cookie: string, id: string, input: object = {}) => (await ask(cookie, { type: "query", source: "run", query: { function: id, turn: Math.random(), input } })).value?.answer;
const save = (cookie: string, id: string, input: object, page: string) => ask(cookie, { type: "action", action: "save", args: [{ function: id, input, page }] });
const share = (cookie: string, page: string, everyone = true) => call("PATCH", `/api/pages/${page}`, { cookie, body: { shared: { everyone, teams: [], people: [] } } });

const newId = () => `file_${randomBytes(16).toString("hex")}`;
const put = (cookie: string, page: string, name: string, data: Uint8Array, id = newId()) => json(call("PUT", `/api/files/${id}?${new URLSearchParams({ page, name })}`, { cookie, file: new Blob([data.slice()]) }));
const get = (cookie: string, id: string, headers?: Record<string, string>) => call("GET", `/api/files/${id}`, { cookie, headers });
const opens = async (id: string) => Promise.all([ada, tao, una, ivo].map(async cookie => (await get(cookie, id)).status));

// Everyone sees the reports of their team and the admins all of them, as the page shows them.
const reports = `
const table = (db) => db.query("create table if not exists reports (id integer primary key, place text, photos text, by text, team text)");

export default async ({ input, viewer, db }) => {
  await table(db);
  const rows = await db.query("select * from reports where team = ? or ? = 'admin' order by id desc limit 50", [viewer.team, viewer.role]);
  return { asked: input.asked ?? null, reports: rows.map((row) => ({ ...row, photos: JSON.parse(row.photos) })) };
};

export async function save({ input, viewer, db }) {
  await table(db);
  if (input.remove) return void await db.query("delete from reports where id = ?", [input.remove]);
  if (!input.place) throw new Error("Say where it is.");
  await db.query("insert into reports (place, photos, by, team) values (?, ?, ?, ?)", [input.place, JSON.stringify(input.photos), viewer.name, viewer.team]);
}`;
/** A page of Ada's that everyone has, with a database of its own. */
async function pageWithForm(store: string, title = "Site reports") {
  const written = (await json(call("POST", "/api/functions", { cookie: ada, body: { title, code: reports, perPerson: true, store, saves: [{ place: "Hall", photos: [{ id: newId(), name: "a.jpg", type: "image/jpeg", size: 3 }] }, { remove: 1 }] } }))).body;
  assert.equal(written.error, undefined);
  const source = `<script>\nconst { data } = useQuery("run", { function: "${written.function}" })\n</script>\n\n{data && <Text>{data.answer.reports.length}</Text>}\n\n<Button onClick={() => actions.save({ function: "${written.function}", input: { place: "Hall", photos: [] } })}>Send</Button>`;
  const { id } = await signedIn.run(ada, () => pagesOf.save({ title, source }));
  await share(ada, id);
  return { page: id, fn: written.function as string, database: (await json(call("GET", `/api/databases?${new URLSearchParams({ database: store })}`, { cookie: ada }))).body.databases[0].database as string };
}
const folderOf = (page: string) => join(process.env.DATA_FOLDER!, "files", "pages", page);
const inFolder = (page: string) => existsSync(folderOf(page)) ? readdirSync(folderOf(page)).length : 0;

test("a photo in a form opens for those to whom the page shows it, and for nobody else", async () => {
  const { page, fn } = await pageWithForm("site reports");
  const { status, body: photo } = await put(tao, page, "crack.png", png);
  assert.deepEqual([status, photo.name, photo.type, photo.size], [201, "crack.png", "image/png", png.length]);
  assert.deepEqual(await opens(photo.id), [404, 200, 404, 404], "until it is sent, only Tao has it");

  const sent = await save(tao, fn, { place: "Hall", photos: [{ ...photo, name: "<b>", type: "text/html", size: 1 }] }, page);
  assert.equal(sent.error, undefined);
  assert.deepEqual((await run(ada, fn)).reports[0].photos, [photo], "the app knows what it is, whatever the browser says");
  // Tao's team sees it in the page, and Ada, who is an admin and has the database. Nobody in the page shows it to Una.
  const lea = (await member(ada, "Lea", { team: "Office" })).cookie;
  assert.equal((await get(lea, photo.id)).status, 404, "the page has not shown it to her yet");
  assert.equal((await run(lea, fn)).reports.length, 1);
  assert.equal((await get(lea, photo.id)).status, 200);
  // Who has the address gets no further, also not with a page that says it back.
  assert.equal((await run(una, fn, { asked: photo.id })).asked, photo.id);
  assert.deepEqual(await opens(photo.id), [200, 200, 404, 404]);
  assert.equal((await call("GET", `/api/files/${photo.id}`)).status, 401);

  // It is looked at each time.
  const [report] = (await run(ada, fn)).reports;
  assert.equal((await save(ada, fn, { remove: report.id }, page)).error, undefined);
  assert.equal((await get(lea, photo.id)).status, 404);
});

test("a photo closes with the page that showed it", async () => {
  const { page, fn } = await pageWithForm("closing"), { body: photo } = await put(tao, page, "a.png", png), mia = (await member(ada, "Mia", { team: "Office" })).cookie;
  await save(tao, fn, { place: "Hall", photos: [photo] }, page);
  const source = (id: string) => `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n{data && <Text>Here</Text>}`;
  const sees = async () => { await run(mia, fn); return (await get(mia, photo.id)).status; };
  assert.equal(await sees(), 200);
  // She made a page from it, and that doesn't keep it open for her.
  await signedIn.run(mia, () => pagesOf.save({ title: "My copy", source: source(fn) }));
  await share(ada, page, false);
  assert.equal(await sees(), 404);
  await share(ada, page);
  assert.equal(await sees(), 200);
  // Neither does an earlier version, once the page only counts them.
  const counts = (await json(call("POST", "/api/functions", { cookie: ada, body: { title: "Count", store: "closing", code: `export default async ({ db }) => (await db.query("select count(*) as count from reports"))[0];` } }))).body;
  assert.equal(counts.error, undefined);
  await signedIn.run(ada, () => pagesOf.save({ id: page, title: "Site reports", source: source(counts.function) }));
  assert.deepEqual(await run(mia, counts.function), { count: 1 });
  assert.deepEqual([await sees(), (await get(tao, photo.id)).status, (await get(ada, photo.id)).status], [404, 200, 200]);
});

test("a form takes only files that somebody put into it themselves, or that the page shows them", async () => {
  const { page, fn } = await pageWithForm("checks"), other = await pageWithForm("other checks");
  const { body: taos } = await put(tao, page, "a.png", png), refused = /is not here any more/u;
  assert.match((await save(una, fn, { place: "Hall", photos: [taos] }, page)).error!, refused, "Una never saw it");
  assert.match((await save(una, fn, { place: `x ${taos.id}`, photos: [] }, page)).error!, refused, "also not in a text");
  assert.match((await save(tao, fn, { place: "Hall", photos: [{ ...taos, id: newId() }] }, page)).error!, refused);
  assert.match((await save(tao, other.fn, { place: "Hall", photos: [taos] }, other.page)).error!, refused, "it is in the other page");
  assert.deepEqual((await run(ada, fn)).reports, []);
  assert.equal((await save(tao, fn, { place: "Hall", photos: [taos] }, page)).error, undefined);
  assert.equal((await save(tao, fn, { place: "Once more", photos: [taos] }, page)).error, undefined, "the page shows it to him");
  assert.equal((await run(ada, fn)).reports.length, 2);

  assert.equal((await put(una, page, "mine.png", png, taos.id)).status, 409, "nobody writes over it");
  assert.equal((await put(tao, page, "a.png", png, taos.id)).body.id, taos.id, "the same one may come twice");
  assert.equal((await put(tao, page, "a.png", png, "file_1")).status, 400);
  assert.equal((await put(tao, page, "a.png", new Uint8Array())).status, 400);
  assert.equal((await put(tao, page, "a.mov", new Uint8Array(50_000_001))).status, 413);
  const { id: hidden } = await signedIn.run(ada, () => pagesOf.save({ title: "Mine", source: "Hello" }));
  assert.equal((await put(tao, hidden, "a.png", png)).status, 404);
});

test("the database gets what the app knows of a file, also when the form sends its list as text", async () => {
  const { page, fn } = await pageWithForm("names"), { body: photo } = await put(tao, page, "a.png", png), wrong = { id: photo.id, name: "invoice.pdf", type: "application/pdf", size: 1 };
  const photosOf = async () => (await run(ada, fn)).reports[0].photos;
  await save(tao, fn, { place: "Hall", photos: [{ ...wrong, note: "The left side" }] }, page);
  assert.deepEqual(await photosOf(), [{ ...photo, note: "The left side" }], "what else the form says of it stays");
  await save(tao, fn, { place: "Hall", photos: JSON.stringify([wrong]) }, page);
  assert.deepEqual(JSON.parse(await photosOf()), [photo]);
  await save(tao, fn, { place: `[see ${photo.id}`, photos: [] }, page);
  assert.equal((await run(ada, fn)).reports[0].place, `[see ${photo.id}`, "and so does a text that is no list");
  assert.equal(kindOfFile({ name: "a.png" }), "picture", "a page can leave the type out");
});

test("an upload is no larger than it may be, also when it doesn't say so, and the same one can come twice at once", async () => {
  const { page } = await pageWithForm("sizes"), id = newId(), path = `/api/files/${id}?${new URLSearchParams({ page, name: "a.png" })}`;
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(controller) { sent++; controller.enqueue(new Uint8Array(5_000_000)); } });
  const { PUT } = await import("../app/api/files/[id]/route.ts");
  const order = new Request(new URL(path, site), { method: "PUT", body: endless, duplex: "half", headers: { host: new URL(site).host, origin: site, cookie: tao } } as RequestInit);
  assert.equal((await PUT(order, { params: Promise.resolve({ id }) })).status, 413);
  assert.ok(sent < 20, `it read ${sent} parts`);
  const both = await Promise.all([put(tao, page, "a.png", png, id), put(tao, page, "a.png", png, id)]);
  assert.deepEqual(both.map(({ body }) => body), [both[0]!.body, both[0]!.body]);
  assert.equal(inFolder(page), 1);
});

test("only a picture is ever shown, and everything else is for taking along", async () => {
  const { page } = await pageWithForm("any file");
  const file = async (name: string, data: Uint8Array) => { const { body } = await put(tao, page, name, data), { headers } = await get(tao, body.id); return [body.name, body.type, headers.get("content-disposition")!.split(";")[0]]; };
  assert.deepEqual(await file("photo.jpg", png), ["photo.jpg.png", "image/png", "inline"]);
  assert.deepEqual(await file("../plan.pdf", pdf), [".. plan.pdf", "application/pdf", "attachment"]);
  assert.deepEqual(await file("photo.png", Buffer.from("<script>alert(1)</script>")), ["photo.png", "application/octet-stream", "attachment"]);
  assert.deepEqual(await file("page.html", Buffer.from("<script>alert(1)</script>")), ["page.html", "application/octet-stream", "attachment"]);
  assert.deepEqual(await file("list.csv", Buffer.from("a,b\n1,2")), ["list.csv", "text/plain", "attachment"]);

  const { body: { id } } = await put(tao, page, "a.png", png), { headers } = await get(tao, id);
  assert.deepEqual([headers.get("content-security-policy"), headers.get("x-content-type-options"), headers.get("cache-control")], ["sandbox", "nosniff", "private, no-cache"]);
  assert.equal((await get(tao, id, { "if-none-match": headers.get("etag")! })).status, 304);
  assert.equal((await get(una, id, { "if-none-match": headers.get("etag")! })).status, 404, "who has a copy is asked too");
});

test("the owner of a page has all its uploads in its menu, and no list of the app has them", async () => {
  const { page, fn } = await pageWithForm("uploads"), other = await pageWithForm("other uploads");
  const { body: first } = await put(tao, page, "a.png", png), { body: second } = await put(una, page, "a.png", png), { body: plan } = await put(una, page, "plan.pdf", pdf);
  const list = async (cookie = ada, id = page) => await json(call("GET", `/api/pages/${id}/files`, { cookie })) as { status: number; body: Uploaded[] };
  assert.deepEqual((await list()).body, [], "nobody sent them yet");
  await save(tao, fn, { place: "Hall", photos: [first] }, page);
  await save(una, fn, { place: "Roof", photos: [second, plan] }, page);
  const { body } = await list();
  assert.deepEqual(body.map(({ name, by }) => [name, by]).sort(), [["a.png", "Tao"], ["a.png", "Una"], ["plan.pdf", "Una"]]);
  assert.deepEqual((await list(ada, other.page)).body, [], "each page has its own");
  assert.equal((await list(tao)).status, 404);

  const zip = await call("GET", `/api/pages/${page}/files?download`, { cookie: ada }), files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.match(zip.headers.get("content-disposition")!, /Site%20reports\.zip/u);
  assert.deepEqual(Object.keys(files).sort(), ["a (2).png", "a.png", "plan.pdf"]);
  assert.deepEqual(Buffer.from(files["plan.pdf"]!), pdf);
  assert.equal((await call("GET", `/api/pages/${page}/files?download`, { cookie: una })).status, 404);

  for (const path of ["/api/documents?search=plan", "/api/databases"]) assert.doesNotMatch(await (await call("GET", path, { cookie: ada })).text(), /plan\.pdf|file_/u);
});

test("in a try of a page the files are only examples, and none of them stays", async () => {
  const { page, fn } = await pageWithForm("tries"), trial = crypto.randomUUID(), example = { id: newId(), name: "photo-1.jpg", type: "image/jpeg", size: 3 };
  const inTry = (body: object) => ask(ada, body);
  assert.equal((await inTry({ type: "action", action: "save", args: [{ function: fn, input: { place: "Hall", photos: [example] }, trial }] })).error, undefined);
  assert.deepEqual((await inTry({ type: "query", source: "run", query: { function: fn, trial } })).value.answer.reports[0].photos, [example]);
  assert.deepEqual([(await run(ada, fn)).reports, inFolder(page), (await get(ada, example.id)).status], [[], 0, 404]);
  assert.match((await save(ada, fn, { place: "Hall", photos: [example] }, page)).error!, /is not here any more/u, "for real it has to be there");

  // Nor does a try let anybody open what is not theirs.
  const { body: photo } = await put(tao, page, "a.png", png);
  await inTry({ type: "action", action: "save", args: [{ function: fn, input: { place: "Hall", photos: [photo] }, trial }] });
  await inTry({ type: "query", source: "run", query: { function: fn, trial } });
  assert.deepEqual(await opens(photo.id), [404, 200, 404, 404]);
});

test("the assistant reads a file and puts it to use, as the person who asks", async () => {
  const { page, fn, database } = await pageWithForm("for the assistant");
  const words = (cookie: string, id: string, part = "") => json(call("GET", `/api/documents/${id}/changes${part}`, { cookie }));
  const made = async (draft: object) => (await json(call("POST", "/api/documents/new", { cookie: tao, body: draft }))).body.document.id as string;
  const fileOf = async (id: string) => new Uint8Array(await (await call("GET", `/api/documents/${id}/file`, { cookie: tao })).arrayBuffer());
  const { body: photo } = await put(tao, page, "a.png", png), { body: list } = await put(tao, page, "list.csv", Buffer.from("bike,serial\nTrail 5,TR5\nCity 2,CT2"));
  const { body: web } = await put(tao, page, "a.webp", Buffer.from("RIFF\u0010\0\0\0WEBPVP8 "));
  assert.match((await words(tao, web.id)).body.text, /call look with its id.*can't go into a document/u);
  const { body: note } = await put(tao, page, "note.docx", await fileOf(await made({ name: "Note", word: { markdown: "# Handed over\n\nThe box is torn." } })));
  const { body: stock } = await put(tao, page, "stock.xlsx", await fileOf(await made({ name: "Stock", sheets: [{ name: "Stock", rows: [["Place", "By"], ["Hall", "Tao"], ["Roof", "Una"]] }] })));
  await save(tao, fn, { place: "Hall", photos: [photo, list, note, stock] }, page);

  assert.deepEqual((await words(ada, note.id)).body, { file: note.id, name: "note.docx", text: (await words(tao, note.id)).body.text });
  assert.match((await words(ada, note.id)).body.text, /Handed over[\s\S]*The box is torn/u);
  assert.equal((await words(ada, list.id, "?from=2&to=2")).body.text, "Trail 5,TR5");
  assert.match((await words(ada, photo.id)).body.text, /1 by 1 pixels.*call look with its id/u);
  assert.equal((await words(una, note.id)).status, 404);
  const { read_document } = documentCalls({ read: async id => ({ id }), find: async () => [], make: async () => { throw new Error(); }, change: async () => { throw new Error(); } });
  for (const named of [note.id, `/api/files/${note.id}`]) assert.deepEqual(await read_document({ document: named }), { id: note.id }, "also for a helper");

  // A photo in a letter, a copy to go on with, and rows for the database.
  const letter = (await json(call("POST", "/api/documents/new", { cookie: ada, body: { name: "Letter", word: { markdown: "# Damage" }, changes: [{ after: 1, picture: photo.id }] } }))).body.document.id;
  assert.match((await words(ada, letter)).body.text, /picture/iu);
  assert.equal((await json(call("POST", "/api/documents/new", { cookie: ada, body: { name: "My note", copy: note.id } }))).body.document.name, "My note.docx");
  assert.equal((await call("POST", "/api/documents/new", { cookie: una, body: { name: "Mine", copy: note.id } })).status, 404);
  const change = { what: "Add the stock", statements: ["insert into reports (place, photos, by, team) select \"Place\", '[]', \"By\", 'Office' from excel"], rows: { document: stock.id } };
  const { body: would } = await json(call("POST", `/api/databases/${database}/changes`, { cookie: ada, body: change }));
  assert.deepEqual(would.changes.map(({ change, count }: { change: string; count: number }) => [change, count]), [["added", 2]], JSON.stringify(would));
});

test("what nobody needs any more goes, and not before", async () => {
  const { page, fn, database } = await pageWithForm("tidy"), later = (days: number) => new Date(Date.now() + days * day);
  const { body: unsent } = await put(tao, page, "unsent.png", png), { body: kept } = await put(tao, page, "kept.png", png), { body: lost } = await put(tao, page, "lost.png", png);
  await save(tao, fn, { place: "Hall", photos: [kept] }, page);
  await save(tao, fn, { place: "Roof", photos: [lost] }, page);
  await save(tao, fn, { remove: 2 }, page);
  await tidyFiles(later(6));
  assert.deepEqual([(await get(tao, unsent.id)).status, inFolder(page)], [200, 3]);
  await tidyFiles(later(8));
  assert.deepEqual([(await get(tao, unsent.id)).status, inFolder(page)], [404, 2]);
  assert.deepEqual((await json(call("GET", `/api/pages/${page}/files`, { cookie: ada }))).body.map(({ name }: Uploaded) => name), ["kept.png"]);
  await tidyFiles(later(19));
  assert.equal(inFolder(page), 2, "a copy of the database can still bring it back");
  await tidyFiles(later(21));
  assert.deepEqual([(await get(tao, lost.id)).status, (await get(ada, kept.id)).status, inFolder(page)], [404, 200, 1]);

  // The page goes, and its uploads some time after it. The rest of the database stays.
  await call("DELETE", `/api/pages/${page}`, { cookie: ada });
  await tidyFiles(later(22));
  assert.equal((await get(ada, kept.id)).status, 200);
  await tidyFiles(later(37));
  assert.deepEqual([(await get(ada, kept.id)).status, inFolder(page)], [404, 0]);
  assert.equal((await call("GET", `/api/databases/${database}/rows?table=reports`, { cookie: ada })).status, 200);
});

test("a photo stays when the app stops right after a row names it", async () => {
  const { page, fn, database } = await pageWithForm("stopped"), { body: photo } = await put(tao, page, "a.png", png), later = (days: number) => new Date(Date.now() + days * day);
  const [sender, owner] = ["Tao", "Ada Spoke"].map(name => listPeople().find(person => person.name === name)!) as [Person, Person];
  await run(ada, fn);
  // What a save does, without the part after it.
  await takeFiles(sender, { photos: [photo] }, findFunction(sender, fn)!);
  const change = async (database: string, ...statements: string[]) => allowChange(owner, (await tryChange(owner, database, { what: "A test", statements })).allow);
  await change(database, `insert into reports (place, photos) values ('Hall', '${JSON.stringify([photo])}')`);
  await tidyFiles(later(8));
  await tidyFiles(later(30));
  assert.equal((await get(ada, photo.id)).status, 200);

  // A binary column names files too. Nothing else may name them, because they go with their database.
  const { body: packed } = await put(tao, page, "packed.png", png);
  await takeFiles(sender, packed, findFunction(sender, fn)!);
  await change(database, "create table plans (title text, files blob)", `insert into plans values ('Roof', jsonb('${JSON.stringify([packed])}'))`);
  await tidyFiles(later(8));
  await tidyFiles(later(30));
  assert.equal((await get(ada, packed.id)).status, 200);
  const other = await pageWithForm("another");
  await run(ada, other.fn);
  await assert.rejects(change(other.database, `insert into reports (place, photos) values ('Hall', '${JSON.stringify([photo])}')`), /belongs to another database/u);

  // One whose save was refused is not in the list of the owner, and goes like a lost one.
  const { body: refused } = await put(tao, page, "b.png", png);
  assert.match((await save(tao, fn, { place: "", photos: [refused] }, page)).error!, /Say where it is/u);
  assert.deepEqual((await json(call("GET", `/api/pages/${page}/files`, { cookie: ada }))).body.map(({ name }: Uploaded) => name).sort(), ["a.png", "packed.png"]);
  await tidyFiles(later(15));
  assert.equal((await get(tao, refused.id)).status, 404);
});

test("the files go at once with their database", async () => {
  const { page, fn, database } = await pageWithForm("forgotten"), { body: photo } = await put(tao, page, "a.png", png);
  await save(tao, fn, { place: "Hall", photos: [photo] }, page);
  assert.equal(inFolder(page), 1);
  assert.equal((await call("DELETE", `/api/databases/${database}`, { cookie: ada })).status, 204);
  assert.deepEqual([(await get(tao, photo.id)).status, inFolder(page)], [404, 0]);

  // Where a file is, somebody put a folder. So it can't be deleted now, and goes later.
  const next = await pageWithForm("stuck"), { body: stuck } = await put(tao, next.page, "b.png", png);
  await save(tao, next.fn, { place: "Hall", photos: [stuck] }, next.page);
  const path = join(folderOf(next.page), readdirSync(folderOf(next.page))[0]!), said = mock.method(console, "error", () => {});
  rmSync(path);
  mkdirSync(path);
  assert.equal((await call("DELETE", `/api/databases/${next.database}`, { cookie: ada })).status, 204);
  await tidyFiles();
  assert.deepEqual([(await get(tao, stuck.id)).status, inFolder(next.page), said.mock.callCount()], [404, 1, 2]);
  rmSync(path, { recursive: true });
  writeFileSync(path, png);
  said.mock.restore();
  await tidyFiles();
  assert.equal(inFolder(next.page), 0);
});

test("a database has the names of the files, for people to read", () => {
  const one: FileRef = { id: newId(), name: "a.png", type: "image/png", size: 3 }, two = { ...one, id: newId(), name: "plan.pdf", type: "application/pdf" };
  assert.deepEqual(filesIn(JSON.stringify([one, two])), [one, two]);
  assert.deepEqual([fileNames([one, two]), fileNames(JSON.stringify(one)), fileNames("Hall"), fileNames("[1]"), fileNames(null), fileNames(`[${one.id}`)], ["a.png, plan.pdf", "a.png", "", "", "", ""]);
  assert.deepEqual(fileIds(`${one.id} ${JSON.stringify([one, two])} file_12`), [one.id, two.id]);
  assert.deepEqual([one, two, { name: "a.docx", type: "application/octet-stream" }].map(kindOfFile), ["picture", "pdf", undefined]);
});
