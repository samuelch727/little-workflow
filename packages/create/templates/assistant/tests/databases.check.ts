import assert from "node:assert/strict";
import { existsSync, readdirSync, utimesSync } from "node:fs";
import { dirname } from "node:path";
import test, { after, before } from "node:test";
import type { SavedPage } from "@little-ui/react/chat";
import { strFromU8, unzipSync } from "fflate";
import { call, cookieOf, find, member } from "./app.ts";
import { open, signedIn, startLocalAssistant, until, words } from "./browser.ts";

// The databases behind the pages: who may read and change one, questions, Excel in and out, the history and the copies.

const { uiPages } = await import("@little-ui/react/chat");
const { newWorkbook } = await import("../lib/office/calculate.ts");
const { tableOf } = await import("../lib/office/table.ts");
const { hasLoose, looseDatabases } = await import("../lib/databases.ts");
const { saveInTurn } = await import("../lib/functions.ts");
const { copiesOf, copyOf, keepCopies, storeFile } = await import("../lib/stores.ts");
const pagesOf = uiPages("/api/ui");

let stop = async () => {};
let ada = "", tao = "", una = "", eva = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Pathology" })).cookie;
  una = (await member(ada, "Una", { team: "Pathology" })).cookie;
  eva = (await member(ada, "Eva", { team: "Office" })).cookie;
});
after(() => stop());

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json().catch(() => undefined) as any }; };
const write = async (cookie: string, code: string, more: object = {}) => (await json(call("POST", "/api/functions", { cookie, body: { title: "Stock", code, ...more } }))).body;
const ask = async (cookie: string, body: object) => { const { status, body: answer } = await json(call("POST", "/api/ui", { cookie, body })); return { status, ...answer as { value?: any; error?: string } }; };
const run = (cookie: string, id: string, input: object = {}) => ask(cookie, { type: "query", source: "run", query: { function: id, turn: Math.random(), input } });
const press = (cookie: string, id: string, input: object, page?: string) => ask(cookie, { type: "action", action: "save", args: [{ function: id, input, page }] });
const keep = (cookie: string, title: string, id: string) => signedIn.run(cookie, () => pagesOf.save({ title, source: `<script>const { data } = useQuery("run", { function: "${id}" })</script>\n\n<Text>{data?.answer.items.length}</Text>\n\n<Button onClick={() => actions.save({ function: "${id}" })}>Save</Button>` })) as Promise<SavedPage>;
const databases = async (cookie: string, only = "") => (await json(call("GET", `/api/databases${only && `?${new URLSearchParams({ database: only })}`}`, { cookie }))).body;
/** What stands under Databases for somebody. */
const listed = async (name: string) => { const person = (await find(ada, `${name}@company.example`))! as Parameters<typeof looseDatabases>[0], all = looseDatabases(person).map(({ title }) => title); assert.equal(hasLoose(person), all.length > 0); return all; };
const query = (cookie: string, database: string, sql: string, more: object = {}) => json(call("POST", `/api/databases/${encodeURIComponent(database)}/ask`, { cookie, body: { sql, ...more } }));
const change = (cookie: string, database: string, body: object) => json(call("POST", `/api/databases/${encodeURIComponent(database)}/changes`, { cookie, body }));
const patch = (cookie: string, database: string, body: object) => json(call("PATCH", `/api/databases/${database}`, { cookie, body }));
const past = async (cookie: string, database: string, search = "") => (await json(call("GET", `/api/databases/${database}/history?${new URLSearchParams({ search })}`, { cookie }))).body.past as { name: string | null; through: string; changes: { table: string; change: string; count: number; first: any[] }[] }[];
const inWords = (entries: Awaited<ReturnType<typeof past>>) => entries.map(({ name, through, changes }) => `${name} | ${through} | ${changes.map(({ table, change, count }) => `${table} ${change} ${count}`).join(", ")}`);

const stock = `
const tables = async (db) => {
  await db.query("create table if not exists items (id integer primary key, name text, lot text unique, left integer, expires text)");
  await db.query("create table if not exists log (id integer primary key, lot text, taken integer, by text, at integer)");
};
export default async ({ db }) => {
  await tables(db);
  return { items: await db.query("select * from items order by expires limit 100") };
};
export async function save({ input, viewer, db }) {
  await tables(db);
  if (input.add) return void await db.query("insert into items (name, lot, left, expires) values (:name, :lot, :left, :expires)", input.add);
  if (input.look) return { items: await db.query("select count(*) as count from items") };
  const [item] = await db.query("update items set left = left - ? where lot = ? and left >= ? returning left", [input.take, input.lot, input.take]);
  if (!item) throw new Error("There is not enough of it.");
  await db.query("insert into log (lot, taken, by, at) values (?, ?, ?, ?)", [input.lot, input.take, viewer.name, Date.now()]);
  return item;
}`;
const xylene = { name: "Xylene", lot: "L-1", left: 10, expires: "2027-02-01" };
const saves = [{ add: xylene }, { take: 2, lot: "L-1" }];
const reading = (sql: string) => `export default async ({ db }) => ({ items: await db.query(${JSON.stringify(sql)}) })`;

let page: SavedPage, fn = "", store = "";

test("a page's database is its maker's until they share it, and then a colleague's assistant answers from it", async () => {
  const made = await write(tao, stock, { store: "pathology stock", saves });
  assert(made.function, made.error);
  fn = made.function;
  page = await keep(tao, "Stock of the pathology", fn);
  await call("PATCH", `/api/pages/${page.id}`, { cookie: tao, body: { shared: { teams: ["Pathology", "Office"] } } });
  assert.equal((await press(tao, fn, { add: xylene }, page.id)).status, 200);
  assert.deepEqual((await press(una, fn, { take: 3, lot: "L-1" }, page.id)).value, { left: 7 });

  const [mine] = (await databases(tao)).databases;
  store = mine.database;
  assert.deepEqual([mine.name, mine.owner, mine.mayChange, mine.pages, mine.tables.map(({ table, rows }: any) => [table, rows])], ["pathology stock", undefined, true, [{ id: page.id, title: "Stock of the pathology" }], [["items", 1], ["log", 1]]]);
  assert.equal(mine.tables[0].columns, "id integer primary key, name text, lot text, left integer, expires text");

  // Una has the page, and not what is behind it.
  assert.deepEqual((await databases(una)).databases, []);
  assert.equal((await query(una, store, "select * from items")).status, 404);
  assert.match((await query(una, "pathology stock", "select * from items")).body.message, /has to be shared/u);
  for (const sub of ["rows?table=items", "history", "file"]) assert.equal((await call("GET", `/api/databases/${store}/${sub}`, { cookie: una })).status, 404, sub);
  assert.match((await write(una, reading("select * from items"), { store: "pathology stock" })).error, /^Tao's page "Stock of the pathology" has a database with this name, and yours would begin empty\. Tao hasn't shared it/u);
  assert.equal((await patch(una, store, { open: true })).status, 404);

  assert.equal((await patch(tao, store, { shared: { teams: ["Pathology"] } })).status, 200);
  assert.deepEqual((await query(una, "Pathology Stock", "select name, left from items")).body, { rows: [{ name: "Xylene", left: 7 }] });
  const [theirs] = (await databases(una, "pathology stock")).databases;
  assert.deepEqual([theirs.owner, theirs.mayChange], ["Tao", false]);
  assert.equal((await query(eva, store, "select 1")).status, 404, "only the team has it");
  assert.equal((await patch(una, store, { open: true })).status, 403);
});

test("who may only read a database changes nothing in it, by no way", async () => {
  for (const sql of ["delete from items", "with x as (select 1) delete from items", "create table mine (a)", "insert into items (name) values ('x') returning id", "attach '/tmp/x' as x", "select 1; delete from items", "drop table items"]) assert.equal((await query(una, store, sql)).status, 400, sql);
  assert.equal((await change(una, store, { what: "Empty it", statements: ["delete from items"] })).status, 403);
  assert.match((await write(una, stock, { store: "pathology stock", saves })).error, /may only read the database/u);
  const sneaky = await write(una, `export default async ({ db }) => ({ items: await db.query("delete from items returning id").catch((error) => [error.message]) })`, { store });
  assert.match(sneaky.answer.items[0], /can only read this database/u);
  const { function: reads } = await write(una, reading("select lot from items"), { store: "pathology stock" });
  assert.deepEqual((await run(una, reads)).value.answer, { items: [{ lot: "L-1" }] });
  assert.deepEqual((await query(tao, store, "select count(*) as items from items")).body.rows, [{ items: 1 }]);

  // What her function may do goes by what she may do now.
  await patch(tao, store, { shared: { people: [] } });
  await new Promise(resolve => setTimeout(resolve, 5100));
  const { error } = await run(una, reads);
  assert.match(error!, /may not use its database any more/u);
  await patch(tao, store, { shared: { teams: ["Pathology"] }, open: true });
});

test("the history has every change with who made it, and nobody can write in it", async () => {
  assert.deepEqual(inWords(await past(tao, store)), ["Una | Stock | items changed 1, log added 1", "Tao | Stock | items added 1", "Tao | Stock | items shaped 1, log shaped 1"]);
  const [taken] = await past(tao, store, "una xylene");
  assert.deepEqual(taken!.changes[0]!.first, [{ before: { id: 1, name: "Xylene", lot: "L-1", left: 10, expires: "2027-02-01" }, after: { left: 7 } }]);
  assert.deepEqual(await past(tao, store, "formalin"), []);
  for (const sql of ["delete from app_history", 'update "app_history_rows" set after = null', "drop table app_history_rows", "create trigger t after insert on items begin delete from app_history_rows; end", "create temp table App_History (a)"]) {
    assert.match((await change(tao, store, { what: "Clean up", statements: [sql] })).body.message, /nobody can write in it/u, sql);
  }
  // A function can't find out the names of the triggers and take them away either.
  const sly = await write(tao, `export default async ({ db }) => {
    await db.query("update items set left = left");
    const [{ name }] = await db.query("select max(name) as name from sqlite_temp_master");
    return { items: [await db.query("drop trigger temp." + name).catch((error) => error.message)] };
  }`, { store: "pathology stock" });
  assert.match(sly.answer.items[0], /nobody can write in it/u);
  // A save that is refused, and one that only looks, leave nothing.
  assert.equal((await press(una, fn, { take: 300, lot: "L-1" }, page.id)).status, 400);
  await press(una, fn, { look: true }, page.id);
  assert.equal((await past(tao, store)).length, 3);
  assert.deepEqual((await query(tao, store, `select h.name, r.in_table as "table", r.change from app_history h join app_history_rows r on r.entry = h.id order by r.id desc limit 1`)).body.rows, [{ name: "Una", table: "log", change: "added" }]);
});

test("the rows of an Excel file go in once the person allowed it, and never through the assistant", async () => {
  const rows = [["Name", "Lot", "Left ", "Expires"], ...Array.from({ length: 320 }, (_, at) => [`Reagent ${at + 1}`, `R-${at + 1}`, at % 40, `2027-${String(at % 12 + 1).padStart(2, "0")}-15`])];
  const file = newWorkbook([{ name: "Stock", rows }]);
  const { body: document } = await json(call("POST", "/api/documents?name=stock-list.xlsx", { cookie: una, file: new Blob([file as Uint8Array<ArrayBuffer>]) }));
  const wanted = { what: "Add the 320 lots from stock-list.xlsx", rows: { document: document.id }, statements: [`insert into items (name, lot, left, expires) select "Name", "Lot", "Left", "Expires" from excel`] };
  const { body: would } = await change(una, store, wanted);
  assert.equal(would.counts, "items added 320");
  assert.deepEqual(would.changes[0].first[0], { after: { id: 2, name: "Reagent 1", lot: "R-1", left: 0, expires: "2027-01-15" } });
  assert.deepEqual((await query(una, store, "select count(*) as items from items")).body.rows, [{ items: 1 }], "nothing is done before they allow it");
  assert.match((await change(tao, store, { allow: would.allow })).body.message, /done already/u, "only she was asked");
  assert.match((await change(una, store, { ...wanted, statements: [`insert into items (lot) select "Lot", "Left" from excel`] })).body.message, /2 values for 1 columns/u);
  assert.match((await change(una, store, { what: "Nothing", statements: ["update items set left = left"] })).body.message, /change nothing/u);
  assert.match((await change(una, store, { ...wanted, statements: [...wanted.statements, "update items set left = 'x' where no_such = 1"] })).body.message, /no such column/u);
  const copies = copiesOf(store).length, both = await Promise.all([1, 2].map(() => change(una, store, { allow: would.allow })));
  // Either of the two can be the first to arrive.
  const [did, late] = both.sort((one, other) => one.status - other.status).map(({ body }) => body);
  assert.deepEqual([did.saved, did.counts], [true, would.counts], did.message);
  assert.match(late.message, /done already/u, "one yes does it once");
  assert.equal(copiesOf(store).length, copies + 1, "there is a copy from right before");
  assert.deepEqual((await query(una, store, "select count(*) as items, sum(left) as left, max(expires) as last from items")).body.rows, [{ items: 321, left: 6247, last: "2027-12-15" }]);
  assert.equal(inWords(await past(tao, store))[0], "Una | Add the 320 lots from stock-list.xlsx | items added 320");
  assert.equal((await run(tao, fn)).value.answer.items.length, 100, "the page shows it at once");
});

test("in the chat, the assistant answers from a database and changes it after the person allowed it", async () => {
  const page = await open(una);
  const made = (await page.say("main", "Make a page where we write down repairs")).find(({ kind }) => kind === "page");
  assert(made?.kind === "page");
  const { databases: [repairs] } = await databases(una, "repairs"), { body: { runs: [{ id: writes }] } } = await json(call("GET", `/api/pages/${made.page}`, { cookie: una }));
  assert.deepEqual(repairs.pages.map(({ id }: { id: string }) => id), [made.page]);
  for (const item of ["Bike 14", "Stand 2"]) assert.equal((await press(una, writes, { add: { item, problem: "It squeaks" } }, made.page)).status, 200);
  assert.deepEqual(words(await page.say("main", "How many repairs are open?")).slice(-1), ["2 of 2 are open."]);

  const asked = async (decide: (question: any) => Promise<object>) => {
    const said = page.say("main", "Mark all repairs as done"), [call, question] = await until(() => Object.entries(page.state.questions)[0]) as [string, any];
    const card = page.screen("main").at(-1)!;
    assert(card.kind === "change" && card.call === call && card.answer === "waiting", JSON.stringify(card));
    assert.deepEqual(question.would.changes.map(({ table, change, count }: any) => [table, change, count]), [["repairs", "changed", 2]]);
    question.answer(await page.as(() => decide(question)));
    return (await said).filter(({ kind }) => kind !== "you").slice(-2);
  };
  const [no, left] = await asked(async () => ({ saved: false }));
  assert.deepEqual([no!.kind === "change" && no!.answer, words([left!])], ["declined", ["I left the list as it was."]]);
  assert.equal((await query(una, repairs.database, "select count(done_at) as done from repairs")).body.rows[0].done, 0);
  const [yes] = await asked(({ allow }) => allow());
  assert.equal(yes!.kind === "change" && yes!.answer, "allowed");
  assert.equal((await query(una, repairs.database, "select count(done_at) as done from repairs")).body.rows[0].done, 2);
  assert.deepEqual(inWords(await past(una, repairs.database)).slice(0, 1), ["Una | Mark every repair as done | repairs changed 2"]);
});

test("what the person allowed is done to the rows that they saw, or not at all", async () => {
  const { function: writes } = await write(tao, `const tables = (db) => db.query("create table if not exists shelves (id integer primary key, name text, items integer)");
    export default async ({ db }) => { await tables(db); return { shelves: await db.query("select * from shelves") }; };
    export async function save({ input, db }) { await tables(db); await db.query("insert or replace into shelves values (:id, :name, :items)", input); }`, { store: "shelves", saves: [{ id: 1, name: "A", items: 0 }] });
  for (const [id, items] of [[1, 0], [2, 5]]) await press(tao, writes, { id, name: `Shelf ${id}`, items });
  const empty = { what: "Take away the empty shelf", statements: ["delete from shelves where items = 0"] }, { body: would } = await change(tao, "shelves", empty);
  // Now another one is empty.
  await press(tao, writes, { id: 1, name: "Shelf 1", items: 7 });
  await press(tao, writes, { id: 2, name: "Shelf 2", items: 0 });
  assert.match((await change(tao, "shelves", { allow: would.allow })).body.message, /changed meanwhile/u);
  assert.deepEqual((await query(tao, "shelves", "select count(*) as shelves from shelves")).body.rows, [{ shelves: 2 }]);
  const { body: again } = await change(tao, "shelves", empty);
  // What others do beside it is no reason to ask again.
  await press(tao, writes, { id: 3, name: "Shelf 3", items: 9 });
  assert.equal((await change(tao, "shelves", { allow: again.allow })).body.saved, true);
  assert.deepEqual((await query(tao, "shelves", "select id from shelves order by id")).body.rows, [{ id: 1 }, { id: 3 }]);
});

test("rows that go because a table goes are in the question and in the history", async () => {
  await write(tao, `export default async ({ db }) => {
    await db.query("create table if not exists rooms (id integer primary key, name text)");
    await db.query("create table if not exists bookings (id integer primary key, room integer references rooms on delete cascade, day text)");
    await db.query("insert or ignore into rooms values (1, 'Lab')");
    await db.query("insert or ignore into bookings values (1, 1, '2027-01-04'), (2, 1, '2027-01-05')");
    return { ok: true };
  }`, { store: "rooms" });
  const { body: would } = await change(tao, "rooms", { what: "Throw the rooms away", statements: ["drop table rooms"] });
  assert.equal(would.counts, "bookings removed 2, rooms shaped 1", would.message);
  assert.equal((await change(tao, "rooms", { allow: would.allow })).body.saved, true);
  const [{ database }] = (await databases(tao, "rooms")).databases;
  assert.equal(inWords(await past(tao, database))[0], "Tao | Throw the rooms away | bookings removed 2, rooms shaped 1");
});

test("a function is looked at without writing anything", async () => {
  const { function: visits } = await write(tao, `export default async ({ db }) => { await db.query("create table if not exists visits (at integer)"); await db.query("insert into visits values (1)"); return (await db.query("select count(*) as count from visits"))[0]; }`, { store: "visits" });
  const count = async () => (await query(tao, "visits", "select count(*) as count from visits")).body.rows[0].count, before = await count();
  const { body: seen } = await json(call("GET", `/api/functions/${visits}`, { cookie: tao }));
  assert.equal(seen.answer.count, before, JSON.stringify(seen));
  assert.match((await json(call("GET", `/api/functions/${visits}?input=${encodeURIComponent('{"n":1}')}`, { cookie: tao }))).body.error, /only read/u);
  assert.equal(await count(), before);
});

test("an answer becomes an Excel file, and so does the whole database", async () => {
  const { body: answer } = await query(una, store, "select lot as Lot, left as Left, expires as Expires from items where expires < '2027-02-01' order by lot", { excel: "Lots that expire in January" });
  assert.deepEqual([answer.rows, answer.first.length, answer.document.name], [27, 5, "Lots that expire in January.xlsx"]);
  const read = (cookie: string, id: string) => call("GET", `/api/documents/${id}/file`, { cookie }).then(async response => new Uint8Array(await response.arrayBuffer()));
  const { columns, rows } = tableOf(await read(una, answer.document.id));
  assert.deepEqual([columns, rows.length, rows[0]], [["Lot", "Left", "Expires"], 27, ["R-1", 0, "2027-01-15"]]);
  assert.equal((await call("GET", `/api/documents/${answer.document.id}`, { cookie: tao })).status, 404, "it is hers alone");

  const response = await call("GET", `/api/databases/${store}/file?timeZone=Asia/Taipei`, { cookie: una }), all = new Uint8Array(await response.arrayBuffer());
  assert.match(response.headers.get("content-disposition")!, /pathology%20stock\.xlsx/u);
  assert.match(strFromU8(unzipSync(all)["xl/workbook.xml"]!), /"items".*"log".*"History"/u);
  assert.equal(tableOf(all, "items").rows.length, 321);
  const [{ at }] = (await query(una, store, "select at from log")).body.rows;
  assert.equal(String(tableOf(all, "log").rows[0]![4]).slice(0, 16), new Date(at + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " "), "a moment is a time on the wall");
  assert.deepEqual(tableOf(all, "History").rows.at(-1)!.slice(1, 5), ["Tao", "Stock", "items", "shaped"]);
  const many = (await query(una, store, "with recursive n(i) as (select 1 union all select i + 1 from n where i < 5000) select i from n")).body;
  assert.deepEqual([many.rows.length, many.more], [200, true]);
});

test("the person looks through the tables, a part at a time", async () => {
  const rows = async (search: string, from = 0) => (await json(call("GET", `/api/databases/${store}/rows?${new URLSearchParams({ table: "items", search, from: String(from) })}`, { cookie: una }))).body;
  const all = await rows("");
  assert.deepEqual([all.count, all.rows.length, all.rows[0].lot], [321, 50, "R-320"]);
  assert.equal((await rows("", 300)).rows.length, 21);
  assert.deepEqual((await rows("reagent r-32")).rows.map(({ lot }: any) => lot), ["R-320", "R-32"]);
  assert.equal((await rows("100%")).count, 0);
  assert.equal((await call("GET", `/api/databases/${store}/rows?table=sqlite_master`, { cookie: una })).status, 400);
});

test("a copy is kept each day, and its owner goes back to one", async () => {
  const at = (text: string) => new Date(Date.now() + 24 * 3_600_000 * Number(text));
  await keepCopies(at("1"));
  const count = copiesOf(store).length;
  await keepCopies(at("1"));
  await keepCopies(at("2"));
  assert.equal(copiesOf(store).length, count, "nothing changed since then");
  const { body: would } = await change(una, store, { what: "Throw everything away", statements: ["delete from items", "drop table log"] });
  assert.equal(would.counts, "items removed 321, log shaped 1");
  assert.equal((await change(una, store, { allow: would.allow })).body.saved, true);
  assert.deepEqual((await query(tao, store, "select count(*) as items from items")).body.rows, [{ items: 0 }]);
  // The one from right before the 320 lots came.
  const before = (await past(tao, store)).length, { copy } = copiesOf(store).at(-1)!;
  assert.equal((await patch(una, store, { goBack: copy })).status, 403);
  const { status, body } = await patch(tao, store, { goBack: copy });
  assert.equal(status, 200, body?.message);
  assert.deepEqual((await query(tao, store, "select count(*) as items, (select count(*) from log) as log from items")).body.rows, [{ items: 1, log: 1 }]);
  const now = await past(tao, store);
  assert.equal(now.length, before + 1, "the history goes on");
  assert.deepEqual([now[0]!.name, now[0]!.through], ["Tao", "Went back to a copy"]);
  assert.deepEqual((await press(una, fn, { take: 1, lot: "L-1" }, page.id)).value, { left: 6 });
  assert.equal((await past(tao, store))[0]!.name, "Una");
  // One that was there for long keeps the last copy of each of 14 days.
  for (let day = 3; day < 23; day++) {
    await press(una, fn, { add: { ...xylene, lot: `D-${day}` } }, page.id);
    await keepCopies(at(String(day)));
  }
  assert(copiesOf(store).length <= 16, String(copiesOf(store).length));
});

test("a copy for a try goes, also when the app stopped before it was over", async () => {
  const [left, now] = [await copyOf(store), await copyOf(store)].map(({ place }) => place as string) as [string, string];
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(left, hourAgo, hourAgo);
  await keepCopies();
  assert.deepEqual([left, now, storeFile(store)].map(file => existsSync(file)), [false, true, true]);
});

test("what one page keeps stands with that page, and under Databases only when it is shared or no page has it", async () => {
  assert.deepEqual([await listed("tao"), await listed("una"), await listed("ada")], [["pathology stock"], ["pathology stock"], []]);
  const { function: first } = await write(tao, reading("select 1 as one"), { store: "badges" });
  assert(!(await listed("tao")).includes("badges"), "it is only in a conversation");
  const badges = await keep(tao, "Badges", first), [{ database }] = (await databases(tao, "badges")).databases;
  assert(!(await listed("tao")).includes("badges"), "its page leads to it");
  assert.deepEqual((await json(call("GET", `/api/pages/${badges.id}`, { cookie: tao }))).body.runs[0].store, { id: database, name: "badges" });
  // The assistant knows it all the same.
  assert((await databases(tao)).databases.some(({ name }: any) => name === "badges"));
  await patch(tao, database, { shared: { people: [(await find(ada, "ada@company.example"))!.id] } });
  assert.deepEqual([(await listed("tao")).includes("badges"), await listed("ada")], [true, ["badges"]]);
  await patch(tao, database, { shared: {} });
  assert.deepEqual([(await listed("tao")).includes("badges"), await listed("ada")], [false, []]);
  await call("DELETE", `/api/pages/${badges.id}`, { cookie: tao });
  assert((await listed("tao")).includes("badges"), "nothing else leads to it now");
  assert.equal((await call("DELETE", `/api/databases/${database}`, { cookie: tao })).status, 204);
});

test("a function may do no more than the person who wrote it, and than whoever uses it once they are gone", async () => {
  const { cookie: noa } = await member(ada, "Noa", { team: "Office" });
  await write(tao, stock, { store: "notes", saves });
  const [{ database }] = (await databases(tao, "notes")).databases;
  await patch(tao, database, { shared: { teams: ["Office"] }, open: true });
  const { function: hers, error } = await write(noa, stock, { store: "notes", saves }), { function: counts } = await write(noa, reading("select count(*) as count from items"), { store: "notes" });
  assert(hers && counts, error);
  const first = await keep(noa, "Notes", hers), second = await keep(noa, "How many", counts);
  const show = (page: SavedPage, teams: string[]) => call("PATCH", `/api/pages/${page.id}`, { cookie: noa, body: { shared: { everyone: false, people: [], teams } } });
  for (const page of [first, second]) await show(page, ["Office"]);
  await keep(eva, "How many of them", counts);
  assert.equal((await press(eva, hers, { add: xylene }, first.id)).status, 200);
  assert.deepEqual((await run(eva, counts)).value.answer.items, [{ count: 1 }]);
  await show(second, []);
  assert.equal((await run(eva, counts)).status, 200, "she may read the database, so her own page goes on");
  await show(second, ["Office"]);
  // A save that waits for its turn goes by what is allowed then.
  const turn = saveInTurn(database, () => new Promise(resolve => setTimeout(resolve, 300))), waits = press(eva, hers, { take: 1, lot: "L-1" }, first.id);
  await new Promise(resolve => setTimeout(resolve, 100));
  await patch(tao, database, { shared: {}, open: false });
  await turn;
  const notAnyMore = /may not use its database any more/u;
  assert.match((await waits).error!, notAnyMore);
  assert.match((await run(eva, counts)).error!, notAnyMore, "nor does it show what it answered before");
  await call("DELETE", `/api/people/${(await find(ada, "noa@company.example"))!.id}`, { cookie: ada });
  assert.match((await run(eva, counts)).error!, notAnyMore, "what was taken away from her doesn't come back");
  // Its owner can show it to Eva.
  await patch(tao, database, { shared: { teams: ["Office"] } });
  assert.deepEqual((await run(eva, counts, { n: 1 })).value.answer.items, [{ count: 1 }]);
  await call("DELETE", `/api/databases/${database}`, { cookie: tao });
  assert(!existsSync(storeFile(database)));
});

test("the data stays when the page goes, and when its maker goes too", async () => {
  await call("DELETE", `/api/pages/${page.id}`, { cookie: tao });
  assert.deepEqual((await databases(tao, "pathology stock")).databases.map(({ name, pages }: any) => [name, pages]), [["pathology stock", undefined]]);
  await write(tao, reading("select 1 as one"), { store: "only mine" });
  const [alone] = (await databases(tao, "only mine")).databases;
  const { id } = (await find(ada, "tao@company.example"))!;
  await call("DELETE", `/api/people/${id}`, { cookie: ada });
  assert(!existsSync(storeFile(alone.database)), "what nobody else had goes with them");
  assert.deepEqual((await query(una, store, "select count(*) > 0 as there from items")).body.rows, [{ there: 1 }]);
  // An admin looks after it then.
  assert.equal((await patch(una, store, { name: "Mine" })).status, 403);
  assert.equal((await patch(ada, store, { name: "Stock of 2027", shared: { teams: ["Pathology", "Office"] } })).status, 200);
  assert.equal((await query(eva, "stock of 2027", "select 1 as one")).status, 200);
  assert.equal((await call("DELETE", `/api/databases/${store}`, { cookie: una })).status, 403);
  assert.equal((await call("DELETE", `/api/databases/${store}`, { cookie: ada })).status, 204);
  assert.deepEqual(readdirSync(dirname(storeFile(store))).filter(name => name.startsWith(store)), [], "nor is a copy for a try left");
  assert.deepEqual(copiesOf(store), []);
});
