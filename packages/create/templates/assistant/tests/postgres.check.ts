import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { after, before } from "node:test";
import type { SavedPage } from "@little-ui/react/chat";
import postgres from "postgres";
import { call, cookieOf, find, member } from "./app.ts";
import { signedIn, startLocalAssistant } from "./browser.ts";

// The databases of the pages in a Postgres of your own. It needs one: `TEST_POSTGRES=postgres://… npm test`. What these
// tests make there, they remove again.

const address = process.env.TEST_POSTGRES, options = { skip: address ? false : "There is no TEST_POSTGRES." };
delete process.env.DATABASES_POSTGRES;

const { uiPages } = await import("@little-ui/react/chat");
const { tableOf } = await import("../lib/office/table.ts");
const { newWorkbook } = await import("../lib/office/calculate.ts");
const { placeOf, inPostgres } = await import("../lib/stores.ts");
const { PostgresStore } = await import("../lib/postgres-store.ts");
const { dropDatabase } = await import("../lib/postgres.ts");
type PostgresPlace = import("../lib/postgres-store.ts").PostgresPlace;
const pagesOf = uiPages("/api/ui");

const server = address ? postgres(address, { max: 1, onnotice: false }) : undefined!;
/** What is there of the app, apart from what was there before. */
const there = async () => (await server`SELECT datname AS name FROM pg_database WHERE starts_with(datname, 'pages_') ORDER BY 1`).map(({ name }) => name as string).filter(name => !known.has(name));
const logins = async () => (await server`SELECT rolname AS name FROM pg_roles WHERE starts_with(rolname, 'pages_')`).map(({ name }) => name as string);
const known = new Set<string>();

let stop = async () => {};
let ada = "", tao = "", una = "";
before(async () => {
  if (!address) return;
  for (const name of await there()) known.add(name);
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Pathology" })).cookie;
  una = (await member(ada, "Una", { team: "Pathology" })).cookie;
});
after(async () => {
  if (!address) return;
  for (const database of await there()) await dropDatabase({ database });
  await server.end();
  await stop();
});

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json().catch(() => undefined) as any }; };
const write = async (cookie: string, code: string, more: object = {}) => (await json(call("POST", "/api/functions", { cookie, body: { title: "Stock", code, ...more } }))).body;
const ask = async (cookie: string, body: object) => { const { status, body: answer } = await json(call("POST", "/api/ui", { cookie, body })); return { status, ...answer as { value?: any; error?: string } }; };
const run = (cookie: string, id: string, input: object = {}) => ask(cookie, { type: "query", source: "run", query: { function: id, turn: Math.random(), input } });
const press = (cookie: string, id: string, input: object, page?: string) => ask(cookie, { type: "action", action: "save", args: [{ function: id, input, page }] });
const databases = async (cookie: string) => (await json(call("GET", "/api/databases", { cookie }))).body;
const query = (cookie: string, database: string, sql: string, more: object = {}) => json(call("POST", `/api/databases/${database}/ask`, { cookie, body: { sql, timeZone: "Asia/Taipei", ...more } }));
const change = (cookie: string, database: string, body: object) => json(call("POST", `/api/databases/${database}/changes`, { cookie, body: { timeZone: "Asia/Taipei", ...body } }));
const past = async (cookie: string, database: string, search = "") => ((await json(call("GET", `/api/databases/${database}/history?${new URLSearchParams({ search })}`, { cookie }))).body.past as { name: string | null; through: string; changes: { table: string; change: string; count: number; first: any[] }[] }[]);
const inWords = (entries: Awaited<ReturnType<typeof past>>) => entries.map(({ name, through, changes }) => `${name} | ${through} | ${changes.map(({ table, change, count }) => `${table} ${change} ${count}`).join(", ")}`);

const stock = `
const tables = async (db) => {
  await db.query("create table if not exists items (id bigint generated always as identity primary key, name text not null, lot text unique, \\"left\\" numeric not null check (\\"left\\" >= 0), expires date, opened boolean default false, by text, at timestamptz not null default now())");
};
export default async ({ db }) => {
  await tables(db);
  return { items: await db.query("select * from items order by expires limit 100"), today: (await db.query("select current_date as today"))[0].today };
};
export async function save({ input, viewer, db }) {
  await tables(db);
  if (input.add) return (await db.query('insert into items (name, lot, "left", expires, by) values (:name, :lot, :left, :expires, :by) returning id, at', { ...input.add, by: viewer.name }))[0];
  if (input.open) return void await db.query("update items set opened = ? where id = ?", [1, input.open]);
  const [item] = await db.query('select * from items where id = ?', [input.take]);
  if (!item) throw new Error("It is not here.");
  try { return (await db.query('update items set "left" = "left" - ? where id = ? returning "left"', [input.much, input.take]))[0]; } catch { throw new Error("There is not enough of it. " + (await db.query("select count(*) as count from items"))[0].count); }
}`;
const xylene = { name: "Xylene", lot: "L-1", left: 2.5, expires: "2027-02-01" };
const saves = [{ add: xylene }, { take: 1, much: 0.5 }, { open: 1 }];

let first = "", old = "", fn = "", store = "", page: SavedPage;

test("with an address in the settings, a new database begins in the Postgres, and one in a file stays there", options, async () => {
  old = (await write(tao, `export default async ({ db }) => { await db.query("create table if not exists seen (at integer)"); await db.query("insert into seen values (unixepoch())"); return { count: (await db.query("select count(*) as count from seen"))[0].count }; };`, { store: "visits" })).function;
  first = (await databases(tao)).databases[0].database;
  process.env.DATABASES_POSTGRES = address;
  assert.deepEqual([typeof (await run(tao, old)).value?.answer.count, (await databases(tao)).databases[0].sql, (await databases(tao)).newOnes], ["number", "SQLite", "PostgreSQL"]);

  const made = await write(tao, stock, { store: "Stock der Pathologie №1", saves });
  assert(made.function, made.error);
  assert.deepEqual([made.saves[0].id, made.saves[1], made.answerAfter.items[0].opened], [1, { left: 2 }, true], "others tried each one first, and the first row is 1 all the same");
  assert.deepEqual(made.others.map(({ saves }: any) => saves.map((each: any) => each.error ?? Object.keys(each.answer ?? {}))), [[["id", "at"], ["left"], []], [["id", "at"], ["left"], []]]);
  assert.match(made.answer.today, /^\d{4}-\d\d-\d\d$/u);
  assert.match((await there()).join(" "), /^pages_stock_der_pathologie_no1_[0-9a-f]{6}$/u, "the examples are gone");
  fn = made.function;
  const { databases: all } = await databases(tao), kept = all.find((each: any) => each.sql === "PostgreSQL");
  store = kept.database;
  assert.deepEqual(kept.tables.map(({ table, rows }: any) => [table, rows]), [["items", 0]]);
  assert.match(kept.tables[0].columns, /^id bigint primary key, name text, .*at timestamp with time zone$/u);
  assert(!JSON.stringify(all).includes(inPostgres(store)!.password) && !JSON.stringify(all).includes(inPostgres(store)!.key));
});

test("what does not work leaves nothing, and says that it is no SQLite", options, async () => {
  const wrong = await write(tao, `export default async ({ db }) => { await db.query("create table a (id integer)"); return await db.query("select date('now', 'localtime') as today"); }`, { store: "another" });
  assert.match(wrong.error, /date\(unknown, unknown\) does not exist/u);
  assert.match(wrong.database, /postgres skill/u);
  const broken = await write(tao, `export default async ({ db }) => { await db.query("create table if not exists b (id integer)"); await db.query("insert into items (name, \\"left\\") values ('x', 1)"); throw new Error("Not today."); }`, { store: "Stock der Pathologie №1" });
  assert.match(broken.error, /Not today\.$/u);
  assert.deepEqual((await query(tao, store, "select count(*) as count from items")).body.rows, [{ count: 0 }]);
  assert.deepEqual([(await there()).length, (await logins()).filter(name => name.startsWith("pages_another") || name.startsWith("pages_try")).length], [1, 0]);
});

test("people save in it under their names, all of it or nothing, and its history says who", options, async () => {
  page = await signedIn.run(tao, () => pagesOf.save({ title: "Stock of the pathology", source: `<script>const { data } = useQuery("run", { function: "${fn}" })</script>\n\n<Text>{data?.answer.items.length}</Text>\n\n<Button onClick={() => actions.save({ function: "${fn}" })}>Save</Button>` })) as SavedPage;
  await call("PATCH", `/api/pages/${page.id}`, { cookie: tao, body: { shared: { teams: ["Pathology"] } } });
  const { value: { id, at } } = await press(una, fn, { add: xylene }, page.id);
  assert(Math.abs(at - Date.now()) < 60_000, "a moment is a number, as everywhere in a page");
  const taken = await Promise.all([1, 2, 3, 4].map(() => press(una, fn, { take: id, much: 1 }, page.id)));
  assert.deepEqual(taken.map(({ value, error }) => value?.left ?? error).sort(), [0.5, 1.5, "There is not enough of it. 1", "There is not enough of it. 1"]);
  await press(tao, fn, { open: id }, page.id);
  const { value: { answer: { items: [item] } } } = await run(una, fn);
  assert.deepEqual([item.left, item.expires, item.opened, item.by], [0.5, "2027-02-01", true, "Una"]);

  const entries = await past(tao, store);
  assert.deepEqual(inWords(entries).slice(0, 4), ["Tao | Stock | items changed 1", "Una | Stock | items changed 1", "Una | Stock | items changed 1", "Una | Stock | items added 1"]);
  assert.deepEqual(entries[0]!.changes[0]!.first[0].after, { opened: true });
  assert.deepEqual(inWords(await past(tao, store, "tao xylene")), ["Tao | Stock | items changed 1"]);
});

test("whoever it is shared with asks it, and changes it only when they may", options, async () => {
  assert.equal((await query(una, store, "select 1")).status, 404);
  await call("PATCH", `/api/databases/${store}`, { cookie: tao, body: { shared: { teams: ["Pathology"] } } });
  assert.deepEqual((await query(una, store, "select name, sum(\"left\") as \"Left\", max(at)::date = current_date as today from items group by name")).body.rows, [{ name: "Xylene", Left: 0.5, today: true }]);
  assert.deepEqual((await query(una, store, "select i from generate_series(1, 5000) as i")).body.rows.length, 200);
  for (const [sql, why] of [["delete from items", /only reads/u], ["with gone as (delete from items returning *) select * from gone", /only read/u], ["select rolpassword from pg_authid", /permission denied/u], ["select app_shape('drop table items')", /only read/u]] as const)
    assert.match((await query(una, store, sql)).body.message, why, sql);
  assert.equal((await change(una, store, { what: "Empty it", statements: ["delete from items"] })).status, 403);

  const book = newWorkbook([{ name: "Lots", rows: [["Item", "Lot", "Qty", "Expiry", "In"], ...Array.from({ length: 30 }, (_, at) => [`Reagent ${at}`, `R-${at}`, at / 2, "2027-03-01", "2027-01-01 08:30"])] }]);
  const { body: document } = await json(call("POST", "/api/documents?name=lots.xlsx", { cookie: tao, file: new Blob([book as Uint8Array<ArrayBuffer>]) }));
  const bring = { what: "Add the 30 lots", rows: { document: document.id }, statements: [`insert into items (name, lot, "left", expires, by, at) select "Item", "Lot", "Qty", "Expiry"::date, 'Tao', "In"::timestamptz from excel`, "create index if not exists items_expire on items (expires)"] };
  const { body: would } = await change(tao, store, bring);
  assert.equal(would.counts, "items added 30, items shaped 1", would.message);
  assert.deepEqual((await query(tao, store, "select count(*) as count from items")).body.rows, [{ count: 1 }]);
  assert.equal((await change(tao, store, { allow: would.allow })).body.saved, true);
  assert.deepEqual((await query(tao, store, "select \"left\", expires, at from items where lot = 'R-3'")).body.rows, [{ left: 1.5, expires: "2027-03-01", at: Date.parse("2027-01-01T08:30+08:00") }]);
  assert.equal(inWords(await past(tao, store))[0], "Tao | Add the 30 lots | items added 30, items shaped 1");

  const { body: answer } = await query(una, store, "select lot as \"Lot\", expires as \"Expires\" from items order by id", { excel: "Lots" });
  assert.equal(answer.rows, 31, answer.message);
  const all = new Uint8Array(await (await call("GET", `/api/databases/${store}/file?timeZone=Asia/Taipei`, { cookie: una })).arrayBuffer());
  assert.deepEqual([tableOf(all, "items").rows.length, tableOf(all, "items").rows[1]![7], tableOf(all, "History").rows.length], [31, "2027-01-01 08:30", 36]);
  const { body: rows } = await json(call("GET", `/api/databases/${store}/rows?${new URLSearchParams({ table: "items", search: "reagent r-2" })}`, { cookie: una }));
  assert.deepEqual([rows.count, rows.rows[0].lot], [11, "R-29"]);
});

test("its login gets nowhere else, and can't change the history", options, async () => {
  const other = await write(una, `export default async ({ db }) => { await db.query("create table if not exists hidden (x text)"); return { ok: true }; }`, { store: "secret" });
  assert(other.function, other.error);
  const secret = inPostgres((await databases(una)).databases.find((each: any) => each.name === "secret").database)!.database, place = placeOf(store) as PostgresPlace;
  const trying = async (sql: string) => {
    const store = new PostgresStore(place, { seconds: 10, by: { name: "Tao", through: "Mischief" }, remembers: true });
    try { await store.query(sql); await store.commit(); return "It did it."; } catch (error) { return (error as Error).message; } finally { await store.close(); }
  };
  const own = /Only tables, indexes and views can be made/u, kept = /app_history by itself/u;
  for (const [sql, why] of [
    [`select * from ${secret}.pages.hidden`, /cross-database references are not implemented/u], [`create table public.mine (x text)`, /permission denied/u], ["select pg_read_file('/etc/passwd')", /permission denied/u],
    ["delete from app_history_rows", kept], ["select app_shape('alter table items drop column by')", kept], ["select app_begin('guess', null, null, 'x', true)", /Only the app/u],
    ["select app_begin(null, null, 'Una', 'x', true)", /Only the app/u], ["create table said as select app_note('drop table items')", own],
    ["alter table items disable trigger all", own], ["drop trigger app_remember on items", own], ["alter table items owner to current_user", own], ["create function f() returns int language sql as 'select 1'", own],
    ["select 1; drop table items", /multiple commands/u], ["select set_config('role', 'pg_monitor', true)", /permission denied/u], ["copy items to '/tmp/items'", /A statement begins with/u],
  ] as const) assert.match(await trying(sql), why, sql);

  const login = postgres(place.address, { max: 1, onnotice: false });
  const said = (sql: string) => login.unsafe(sql).then(() => "It did it.", (error: Error) => error.message);
  assert.match(await said("insert into items (name, \"left\") values ('x', 1)"), kept);
  for (const sql of ["update app_history set name = 'Una'", "delete from app_history_rows", "alter table items disable trigger all", "drop schema pages cascade", "create table mine (x text)", "create table public.mine (x text)", "set session_replication_role = replica"]) assert.match(await said(sql), /permission denied|must be owner/u, sql);
  await login.end();
  const elsewhere = new URL(place.address);
  elsewhere.pathname = `/${secret}`;
  const stranger = postgres(elsewhere.href, { max: 1, onnotice: false });
  assert.match(await stranger.unsafe("select 1").then(() => "It got in.", (error: Error) => error.message), /permission denied for database/u);
  await stranger.end();
});

test("what the person allowed is done to the rows that they saw, and nothing of a run is left for the next", options, async () => {
  await press(tao, fn, { add: { ...xylene, lot: "E-1", left: 0.5 } }, page.id);
  const { value: { id } } = await press(tao, fn, { add: { ...xylene, lot: "E-2", left: 1 } }, page.id);
  const { body: would } = await change(tao, store, { what: "Take away the one with the least", statements: [`delete from items where lot like 'E-%' and "left" = (select min("left") from items where lot like 'E-%')`] });
  assert.equal(would.counts, "items removed 1", would.message);
  await press(tao, fn, { take: id, much: 0.9 }, page.id);
  assert.match((await change(tao, store, { allow: would.allow })).body.message, /changed meanwhile/u, "now it would take away the other one");
  const { body: again } = await change(tao, store, { what: "Take both away", statements: ["delete from items where lot like 'E-%'"] });
  await press(tao, fn, { open: 1 }, page.id);
  const done = await Promise.all([1, 2].map(() => change(tao, store, { allow: again.allow })));
  assert.deepEqual(done.map(({ status }) => status).sort(), [200, 409]);

  const place = placeOf(store) as PostgresPlace, inOne = async (...all: string[]) => {
    const store = new PostgresStore(place, { seconds: 10, by: { name: "Tao", through: "Settings" } }), said = [];
    try { for (const sql of all) said.push(await store.query(sql).catch((error: Error) => error.message)); await store.commit(); return said; } finally { await store.close(); }
  };
  await inOne("select set_config('default_transaction_read_only', 'on', false)", "select pg_advisory_lock(7)");
  assert.deepEqual(await inOne("select current_setting('default_transaction_read_only') as only, (select count(*) from pg_locks where locktype = 'advisory') as locks"), ['[{"only":"off","locks":0}]']);
  // A name that is none stops the transaction itself.
  await assert.rejects(inOne("create table if not exists a (x int)", "insert into a values (1)", "alter table a add column if not exists 1x int"), /Nothing was saved/u);
  assert.match((await query(tao, store, "select * from a")).body.message, /does not exist/u);
});

test("another program gets a login from the owner, which only reads", options, async () => {
  const path = `/api/databases/${store}/login`;
  assert.deepEqual([(await call("POST", path, { cookie: una })).status, (await call("POST", `/api/databases/${first}/login`, { cookie: tao })).status], [403, 400]);
  const { body: login } = await json(call("POST", path, { cookie: tao }));
  const reads = (address: string, sql: string) => { const program = postgres(address, { max: 1, onnotice: false }); return program.unsafe(sql).then(rows => rows[0], (error: Error) => error.message).finally(() => program.end()); };
  assert.deepEqual(await reads(login.address, "select count(*)::int as count from items"), { count: 31 });
  assert.match(String(await reads(login.address, "delete from items")), /permission denied/u);
  await change(tao, store, { what: "Places", statements: ["create table places (name text)"] }).then(({ body: { allow } }) => change(tao, store, { allow }));
  assert.deepEqual(await reads(login.address, "select count(*)::int as count from places"), { count: 0 }, "also what is made later");
  const { body: fresh } = await json(call("POST", path, { cookie: tao }));
  assert.match(String(await reads(fresh.address, "select count(*)::int as count from app_history")), /object/u);
  assert.equal((await call("DELETE", path, { cookie: tao })).status, 204);
  const [{ may }] = await server`SELECT rolcanlogin AS may FROM pg_roles WHERE rolname = ${login.user}` as unknown as [{ may: boolean }];
  assert.equal(may, false);
});

test("a changed function goes on with what is there, and a schedule writes in it", options, async () => {
  const more = await write(tao, `export default async ({ db, scheduled }) => { await db.query("alter table items add column if not exists unit text default 'ml'"); await db.query("create table if not exists days (day date primary key, items bigint)");
    if (scheduled) await db.query("insert into days select current_date, count(*) from items on conflict (day) do update set items = excluded.items"); return { days: await db.query("select * from days"), units: await db.query("select distinct unit from items") }; }`, { store: "Stock der Pathologie №1", schedule: { every: "1m" } });
  assert.deepEqual(more.answer?.units, [{ unit: "ml" }], more.error);
  assert.deepEqual([more.answer.days.length, (await query(tao, store, "select * from days")).body.rows], [1, []], "trying it writes nothing down");
  assert.equal(inWords(await past(tao, store))[0], "Tao | Stock | items shaped 1, days shaped 1");
});

test("what something outside sends arrives in it, all of it or nothing", options, async () => {
  const { id } = (await json(call("POST", "/api/inputs", { cookie: una, body: { name: "Weight", from: "my scale", steps: ["Paste the address."] } }))).body;
  const { path } = (await json(call("GET", `/api/inputs/${id}/address`, { cookie: una }))).body;
  const arrive = (body: object) => json(call("POST", path, { body, origin: "" }));
  assert.equal((await arrive({ kilos: "72.4" })).status, 202);
  const fn = await write(una, `export async function receive({ input, at, db }) {
  await db.query("insert into weights (kilos, at) values (?, ?)", [parseFloat(input.kilos), new Date(at).toISOString()]);
  if (input.kilos === "none") throw new Error("It has no weight in it.");
}
export default async ({ db }) => { await db.query("create table if not exists weights (id bigint generated always as identity primary key, kilos float8, at timestamptz)"); return { kilos: (await db.query("select kilos from weights order by id limit 100")).map(({ kilos }) => kilos) }; };`, { store: "weights", receives: { input: id } });
  assert.deepEqual([fn.error, fn.arrived, fn.answerAfter], [undefined, { tried: 1 }, { kilos: [72.4] }]);
  await signedIn.run(una, () => pagesOf.save({ title: "Weight", source: `<script>\nconst { data } = useQuery("run", { function: "${fn.function}" })\n</script>\n\n{data && <Text>{data.answer.kilos.length}</Text>}` }));
  assert.equal((await arrive({ kilos: "71.9" })).status, 200);
  assert.equal((await arrive({ kilos: "none" })).status, 202);
  assert.deepEqual((await run(una, fn.function)).value.answer.kilos, [72.4, 71.9]);
});

test("a function asks several things at once, and the app goes on when the Postgres doesn't", options, async () => {
  const several = await write(tao, `export default async ({ db }) => { const [a, b, c] = await Promise.all([db.query("select 1 as n"), db.query("select no_such").catch((error) => error.message), db.query("select count(*) as n from items")]); return { a, b, c }; }`, { store: "Stock der Pathologie №1" });
  assert.deepEqual(several.answer, { a: [{ n: 1 }], b: 'column "no_such" does not exist', c: [{ n: 31 }] }, several.error);
  process.env.DATABASES_POSTGRES = "postgres://pebble:x@127.0.0.1:1/pebble";
  const { databases: all } = await databases(tao);
  process.env.DATABASES_POSTGRES = address;
  assert.deepEqual(all.map(({ sql, tables, problem }: any) => [sql, !!tables, problem?.slice(0, 27)]).sort(), [["PostgreSQL", false, "Its Postgres doesn't answer"], ["SQLite", true, undefined]]);
});

test("a program is signed in to one database at a time, and waits when the server has no place for it", /-pooler\./.test(process.env.TEST_POSTGRES ?? "") ? { skip: "A pooler keeps connections of its own." } : options, async () => {
  const mine = inPostgres(store)!.database, secret = (await databases(una)).databases.find((each: any) => each.name === "secret").database, other = inPostgres(secret)!.database;
  const look = async (id: string) => { const one = new PostgresStore(placeOf(id) as PostgresPlace, { seconds: 10, readOnly: true }); try { return await one.query("select 1 as n"); } finally { await one.close(); } };
  const here = async () => (await server`SELECT usename AS name FROM pg_stat_activity WHERE usename IN ${server([mine, other])} ORDER BY 1`).map(({ name }) => name);
  // The programs of the tests before are still there.
  await server`SELECT pg_terminate_backend(pid, 1000) FROM pg_stat_activity WHERE usename IN ${server([mine, other])}`;
  // This one was signed out too, and signs in again.
  await look(store);
  assert.deepEqual(await here(), [mine]);
  await look(secret);
  for (let tries = 0; tries < 50 && (await here()).length > 1; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await here(), [other]);

  await server.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${mine}'; ALTER ROLE "${mine}" CONNECTION LIMIT 1`);
  const holds = postgres((placeOf(store) as PostgresPlace).address, { max: 1 });
  await holds`select 1`;
  const waits = look(store);
  assert.equal(await Promise.race([waits, new Promise(resolve => setTimeout(resolve, 600, "It waits."))]), "It waits.");
  await holds.end();
  assert.equal(await waits, '[{"n":1}]');
  await server.unsafe(`ALTER ROLE "${mine}" CONNECTION LIMIT -1`);
});

test("photos of a form stand in it too, and stay as long as a row names them", options, async () => {
  const { tidyFiles } = await import("../lib/page-files.ts"), file = { id: `file_${"a".repeat(32)}`, name: "a.png", type: "image/png", size: 3 };
  const made = await write(tao, `
export default async ({ db }) => {
  await db.query("create table if not exists damage (id integer generated always as identity primary key, place text, photos jsonb)");
  return await db.query("select * from damage order by id");
};
export async function save({ input, db }) {
  if (input.remove) return void await db.query("delete from damage where id = ?", [input.remove]);
  await db.query("insert into damage (place, photos) values (?, ?)", [input.place, JSON.stringify(input.photos)]);
}`, { store: "damage", saves: [{ place: "Hall", photos: [file] }, { remove: 1 }] });
  assert(made.function, made.error);
  const { id: on } = await signedIn.run(tao, () => pagesOf.save({ title: "Damage", source: `<script>const { data } = useQuery("run", { function: "${made.function}" })</script>\n\n<Text>{data?.answer.length}</Text>` })) as SavedPage;
  const put = async (name: string) => (await json(call("PUT", `/api/files/file_${randomBytes(16).toString("hex")}?${new URLSearchParams({ page: on, name })}`, { cookie: tao, file: new Blob(["a photo"]) }))).body;
  const gone = await put("gone.txt"), kept = await put("kept.txt"), status = async ({ id }: { id: string }) => (await call("GET", `/api/files/${id}`, { cookie: tao })).status;
  for (const photo of [gone, kept]) assert.equal((await press(tao, made.function, { place: "Hall", photos: [photo] }, on)).error, undefined);
  assert.deepEqual((await run(tao, made.function)).value.answer.map(({ photos }: any) => photos), [[gone], [kept]]);

  await press(tao, made.function, { remove: 1 }, on);
  for (const days of [1, 16]) await tidyFiles(new Date(Date.now() + days * 86_400_000));
  assert.deepEqual([await status(gone), await status(kept)], [404, 200]);
  assert.equal((await call("DELETE", `/api/databases/${(await databases(tao)).databases.find((each: any) => each.name === "damage").database}`, { cookie: tao })).status, 204);
  assert.equal(await status(kept), 404);
});

test("the assistant tries its page in a copy, and whoever looks at the page meanwhile notices nothing", options, async () => {
  const before = await there(), count = async () => (await query(tao, store, "select count(*) as count from items")).body.rows[0].count, items = await count();
  const inTry = (trial = crypto.randomUUID()) => ({
    save: (input: object) => ask(tao, { type: "action", action: "save", args: [{ function: fn, input, trial }] }),
    read: async () => (await ask(tao, { type: "query", source: "run", query: { function: fn, trial } })).value.answer.items.length,
  });
  let tries = true;
  const looks = (async () => { const errors = []; while (tries) { const { error } = await run(una, fn, { n: Math.random() }); if (error) errors.push(error); } return errors; })();
  const first = inTry();
  assert.equal((await first.save({ add: { ...xylene, lot: "L-try" } })).status, 200);
  assert.deepEqual([await first.read(), await inTry().read(), await count()], [items + 1, items, items]);
  tries = false;
  assert.deepEqual(await looks, []);
  assert.equal((await there()).length, before.length + 2);

  const holds = postgres((placeOf(store) as PostgresPlace).address, { max: 1 });
  await holds.begin(async sql => {
    await sql`select 1`;
    assert.match((await inTry().save({ open: 1 })).error!, /another program works there/u);
  });
  await holds.end();
});

test("when it is deleted, or its maker goes, nothing of it stays there", options, async () => {
  const { database } = inPostgres(store)!;
  assert.equal((await call("DELETE", `/api/databases/${store}`, { cookie: una })).status, 403);
  assert.equal((await call("DELETE", `/api/databases/${store}`, { cookie: tao })).status, 204);
  assert.deepEqual([(await there()).some(name => name.startsWith(database)), (await logins()).filter(name => name.startsWith(database))], [false, []]);
  const { id } = (await find(ada, "una@company.example"))!;
  await call("DELETE", `/api/people/${id}`, { cookie: ada });
  for (let tries = 0; tries < 50 && (await there()).length; tries++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(await there(), []);
});
