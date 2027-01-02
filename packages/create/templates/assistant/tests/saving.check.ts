import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { SavedPage } from "@little-ui/react/chat";
import { call, cookieOf, member } from "./app.ts";
import { open, signedIn, startLocalAssistant, words } from "./browser.ts";

const { uiPages } = await import("@little-ui/react/chat");
const { withPointed } = await import("../lib/pointed.ts");
const pagesOf = uiPages("/api/ui");

let stop = async () => {};
let ada = "", tao = "", una = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Office" })).cookie;
  una = (await member(ada, "Una")).cookie;
});
after(() => stop());

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json() as any }; };
const write = async (cookie: string, code: string, more: object = {}) => (await json(call("POST", "/api/functions", { cookie, body: { title: "A test", code, ...more } }))).body;
const ask = async (cookie: string, body: object) => { const { status, body: answer } = await json(call("POST", "/api/ui", { cookie, body })); return { status, ...answer as { value?: any; error?: string } }; };
const run = async (cookie: string, id: string, input: object = {}) => (await ask(cookie, { type: "query", source: "run", query: { function: id, turn: Math.random(), input } }));
/** What a page does when somebody presses a button in it. */
const press = (cookie: string, id: string, input: object, page?: string) => ask(cookie, { type: "action", action: "save", args: [{ function: id, input, page }] });
const keep = (cookie: string, source: string) => signedIn.run(cookie, () => pagesOf.save({ title: "Rooms", source })) as Promise<SavedPage>;
const share = (cookie: string, page: string) => call("PATCH", `/api/pages/${page}`, { cookie, body: { shared: { everyone: true, teams: [], people: [] } } });
const pageOf = async (cookie: string, id: string) => (await json(call("GET", `/api/pages/${id}`, { cookie }))).body;
const source = (id: string, before = "") => `<script>
${before}
const [turn, setTurn] = useState(0)
const { data } = useQuery("run", { function: "${id}", turn })
const book = async () => { await actions.save({ function: "${id}", input: { room: "Attic", day: "2026-12-31" } }); setTurn(turn + 1) }
</script>

<Button onClick={book}>Book</Button>

{data && <Text>{data.answer.booked.length}</Text>}`;

const rooms = `
const table = (db) => db.query("create table if not exists booked (room text, day text, by text, email text, primary key (room, day))");

export default async ({ db }) => {
  await table(db);
  return { booked: await db.query("select room, day, by from booked order by day, room") };
};

export async function save({ input, viewer, db }) {
  await table(db);
  if (input.free) {
    const [mine] = await db.query("select email from booked where room = ? and day = ?", [input.free, input.day]);
    if (mine?.email !== viewer.email && viewer.role !== "admin") throw new Error("Only the person who booked it can give it back.");
    await db.query("delete from booked where room = ? and day = ?", [input.free, input.day]);
    return { free: input.free };
  }
  const [taken] = await db.query("select by from booked where room = ? and day = ?", [input.room, input.day]);
  if (taken) throw new Error(input.room + " is taken by " + taken.by + ".");
  await db.query("insert into booked values (?, ?, ?, ?)", [input.room, input.day, viewer.name, viewer.email]);
  return { room: input.room };
}`;
const day = "2026-12-31";
const more = { store: "rooms", saves: [{ room: "Attic", day }, { free: "Attic", day }, { room: "Hall", day }] };

test("the assistant makes a list that everyone fills in", async () => {
  const page = await open(ada);
  const said = await page.say("main", "Make a page where we write down repairs");
  assert.deepEqual(said.map(({ kind }) => kind), ["you", "function", "page", "assistant"], JSON.stringify(words(said)));
  const card = said[2]!;
  assert(card.kind === "page");
  await share(ada, card.page);
  const { runs: [fn], asks } = await pageOf(tao, card.page);
  assert.deepEqual([fn.saves, fn.stored > 0, asks], [true, true, undefined]);
  const repairs = async () => (await run(una, fn.id)).value.answer.repairs.map(({ item, by, doneBy }: { item: string; by: string; doneBy: string | null }) => [item, by, doneBy]);
  assert.deepEqual(await repairs(), []);
  assert.equal((await press(tao, fn.id, { add: { item: " Bike 14 ", problem: "Flat tire" } }, card.page)).status, 200);
  assert.deepEqual(await repairs(), [["Bike 14", "Tao", null]]);
  assert.equal((await press(una, fn.id, { remove: 1 }, card.page)).error, "Only the person who added it can remove it.");
  assert.equal((await press(una, fn.id, { done: 1 }, card.page)).status, 200);
  assert.deepEqual(await repairs(), [["Bike 14", "Tao", "Una"]]);

  // To change the page, the assistant opens it in the chat. That works only with the actions that a page may use.
  await page.say("main", withPointed({ at: `/pages/${card.page}`, title: "Repairs", label: "Add", about: 'the button "Add".' }, "Show the cities too"));
  const opened = page.assistant.read().opened[page.main()]!.chat.messages.flatMap(({ parts }) => parts).find(part => part.type === "tool-open_page") as { state: string; output?: { version?: number } };
  assert.deepEqual([opened?.state, opened?.output?.version], ["output-available", 1], JSON.stringify(opened));
});

test("a function is tried with what the page sends to it, and nothing of that stays", async () => {
  const written = await write(ada, rooms, more);
  assert.equal(written.error, undefined);
  assert.deepEqual([written.answer, written.saves, written.answerAfter], [{ booked: [] }, [{ room: "Attic" }, { free: "Attic" }, { room: "Hall" }], { booked: [{ room: "Hall", day, by: "Ada Spoke" }] }]);
  // Ada is an admin. The others are a member of her team, and one of another team. Each tries it right before she does.
  for (const { saves } of written.others) assert.deepEqual(saves, [{ answer: { room: "Attic" } }, { error: "Only the person who booked it can give it back." }, { answer: { room: "Hall" } }]);
  assert.equal(written.others.length, 2);
  assert.deepEqual((await run(ada, written.function)).value.answer, { booked: [] });
  assert.deepEqual((await json(call("GET", `/api/functions/${written.function}`, { cookie: ada }))).body.saves, more.saves);
});

test("whoever opens a page saves in it with their name, and sees it at once", async () => {
  const { function: id } = await write(ada, rooms, more);
  const page = await keep(ada, source(id));
  assert.equal((await press(tao, id, { room: "Attic", day }, page.id)).status, 404, "it is not shared yet");
  await share(ada, page.id);
  const shown = await pageOf(tao, page.id);
  assert.deepEqual([shown.runs[0].saves, shown.asks], [true, undefined]);

  assert.deepEqual((await run(una, id)).value.answer.booked, []);
  assert.deepEqual(await press(tao, id, { room: "Attic", day }, page.id), { status: 200, ok: true, value: { room: "Attic" } });
  // A function runs once in five seconds, but never gives what was there before somebody saved.
  for (const cookie of [tao, una, ada]) assert.deepEqual((await run(cookie, id)).value.answer.booked, [{ room: "Attic", day, by: "Tao" }]);
  assert.deepEqual(await press(una, id, { room: "Attic", day }, page.id), { status: 400, ok: false, error: "Attic is taken by Tao." });
  assert.equal((await press(una, id, { free: "Attic", day }, page.id)).error, "Only the person who booked it can give it back.");
  assert.equal((await press(tao, id, { free: "Attic", day }, page.id)).status, 200);
  assert.deepEqual((await run(una, id)).value.answer.booked, []);

  // In a chat nobody says whose page it is.
  assert.match((await press(tao, id, { room: "Attic", day })).error!, /Open their page/u);
  assert.equal((await press(ada, id, { room: "Attic", day })).status, 200);
});

test("others save only in the page itself, as it is now and as long as they have it", async () => {
  const { function: id } = await write(ada, rooms, { ...more, store: "votes" });
  const page = await keep(ada, source(id)), unshare = () => call("PATCH", `/api/pages/${page.id}`, { cookie: ada, body: { shared: { everyone: false, teams: [], people: [] } } });
  await share(ada, page.id);
  const book = (cookie: string, where: string) => press(cookie, id, { room: "Attic", day }, where).then(({ status, error }) => error ?? status);
  // Tao's own page with it shows what is in there, and saves nothing.
  const copy = await keep(tao, source(id));
  assert.equal(await book(tao, copy.id), "Somebody else made this. Open their page to save something in it.");
  assert.equal(await book(tao, page.id), 200);
  assert.equal((await run(tao, id)).value.answer.booked.length, 1);

  // Ada closes it. A page that is still open somewhere says so, and shows nothing new.
  const closed = `<script>\nconst { data } = useQuery("run", { function: "ID" })\n</script>\n\n<Text>{data?.answer.booked.length}</Text>`;
  const gone = "This page has changed, or it isn't shared with you any more. Load it again.";
  // First only the button goes, and then the function that saves.
  await signedIn.run(ada, () => pagesOf.save({ id: page.id, title: "Rooms", source: closed.replace("ID", id) }));
  assert.deepEqual([await book(tao, page.id), (await run(tao, id)).status], [gone, 200]);
  const { function: shows, error } = await write(ada, rooms.replace(/export async function save[\s\S]*/u, ""), { store: "votes" });
  assert.equal(error, undefined);
  await signedIn.run(ada, () => pagesOf.save({ id: page.id, title: "Rooms", source: closed.replace("ID", shows) }));
  assert.deepEqual([await book(tao, page.id), (await run(tao, id)).error], [gone, gone]);
  assert.equal((await run(tao, shows)).value.answer.booked.length, 1);
  await keep(tao, closed.replace("ID", shows));

  await unshare();
  for (const which of [id, shows]) assert.equal((await run(tao, which)).status, 404, "not in the page that he made from it either");
  assert.equal((await run(ada, id)).status, 200);
});

test("the assistant tries a page with a copy of what people saved", async () => {
  const { function: id } = await write(ada, rooms, { ...more, store: "tried" });
  const page = await keep(ada, source(id));
  await share(ada, page.id);
  await press(tao, id, { room: "Attic", day }, page.id);
  const inTry = (trial: string, cookie = ada) => ({
    save: (input: object) => ask(cookie, { type: "action", action: "save", args: [{ function: id, input, trial }] }),
    read: async () => (await ask(cookie, { type: "query", source: "run", query: { function: id, trial } })).value.answer.booked.map(({ room }: { room: string }) => room),
  });
  const first = inTry(crypto.randomUUID());
  assert.equal((await first.save({ room: "Attic", day })).error, "Attic is taken by Tao.");
  assert.equal((await first.save({ room: "Hall", day })).status, 200);
  assert.deepEqual(await first.read(), ["Attic", "Hall"], "it sees at once what it saved");
  // Nobody else sees that, and the next try begins anew.
  for (const cookie of [ada, tao]) assert.deepEqual((await run(cookie, id)).value.answer.booked.map(({ room }: { room: string }) => room), ["Attic"]);
  assert.deepEqual(await inTry(crypto.randomUUID()).read(), ["Attic"]);
  const trial = crypto.randomUUID();
  await inTry(trial).save({ room: "Hall", day });
  assert.deepEqual(await inTry(trial, tao).read(), ["Attic"], "not even with the same id");
});

test("of two people who save the same at once, one gets it", async () => {
  const { function: id } = await write(una, rooms, { ...more, store: "race" });
  const page = await keep(una, source(id));
  await share(una, page.id);
  const looks = [run(ada, id), run(tao, id)];
  const answers = await Promise.all([ada, tao, una].map(cookie => press(cookie, id, { room: "Attic", day }, page.id)));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 400, 400]);
  await Promise.all(looks);
  assert.equal((await run(ada, id)).value.answer.booked.length, 1, "also when a look began before it");
});

test("a save that fails leaves nothing behind", async () => {
  const code = `const table = (db) => db.query("create table if not exists steps (name text)");
    export default async ({ db }) => { await table(db); return { steps: await db.query("select name from steps") }; };
    export const save = async ({ input, db }) => {
      await table(db);
      await db.query("insert into steps values (?)", [input.name]);
      if (input.name === "bad") throw new Error("Not that one.");
    };`;
  const { function: id, saves, answerAfter } = await write(ada, code, { store: "steps", saves: [{ name: "good" }] });
  assert.deepEqual([saves, answerAfter], [[null], { steps: [{ name: "good" }] }]);
  assert.equal((await press(ada, id, { name: "bad" })).error, "Not that one.");
  assert.deepEqual((await run(ada, id)).value.answer.steps, []);
  assert.equal((await press(ada, id, { name: "good" })).status, 200);
  assert.deepEqual((await run(ada, id)).value.answer.steps, [{ name: "good" }]);
});

test("a save that goes wrong in the middle leaves nothing behind either", async () => {
  // SQLite ends the transaction by itself when the disk is full, and here. What comes after that would stay alone.
  const code = `const table = (db) => db.query("create table if not exists steps (name text primary key on conflict rollback)");
    export default async ({ db }) => { await table(db); return { steps: await db.query("select name from steps") }; };
    export const save = async ({ input, db }) => {
      await table(db);
      const errors = [];
      for (const name of input.names) await db.query("insert into steps values (?)", [name]).catch((error) => errors.push(error.message));
      return { errors, long: "a".repeat(input.long ?? 0) };
    };`;
  const { function: id, error } = await write(ada, code, { store: "middle", saves: [{ names: ["a"] }] });
  assert.equal(error, undefined);
  assert.match((await press(ada, id, { names: ["a", "a", "b"] })).error!, /^Nothing was saved: UNIQUE/u);
  assert.match((await press(ada, id, { names: ["c"], long: 1_000_001 })).error!, /Return less/u);
  assert.deepEqual((await run(ada, id)).value.answer.steps, []);
  assert.deepEqual((await press(ada, id, { names: ["d"] })).value, { errors: [], long: "" });
  assert.deepEqual((await run(ada, id)).value.answer.steps, [{ name: "d" }]);
});

test("the assistant hears what is missing", async () => {
  const reads = "export default async () => ({ a: 1 });", saves = "export async function save({ input }) { return { got: input.a }; }";
  assert.match((await write(una, reads + saves, { store: "a" })).error, /`saves`/u);
  assert.match((await write(una, reads + saves, { saves: [{}] })).error, /`store`/u);
  assert.match((await write(una, reads, { store: "a", saves: [{}] })).error, /exports a function `save`/u);
  assert.match((await write(una, saves, { store: "a", saves: [{}] })).error, /no default export/u);
  assert.match((await write(una, `${reads}export async function save() { throw new Error("Full."); }`, { store: "a", saves: [{}] })).error, /`save` with example 1: Full\./u);
  const { function: id } = await write(una, reads);
  assert.match((await press(una, id, {})).error!, /saves nothing/u);
  await assert.rejects(keep(una, "<Button onClick={() => actions.remove()}>Go</Button>"), /`actions\.remove` is not available in a saved page/u);
});

test("what a person reads gets to nobody else without them", async () => {
  // Both would let the owner of a page read what only those who open it may see.
  const code = `const table = (db) => db.query("create table if not exists seen (what text)");
    export default async ({ input, db }) => { await table(db); if (input.seen) await db.query("insert into seen values (?)", [input.seen]); return { booked: await db.query("select what from seen") }; };
    export async function save({ input, db, data }) {
      await table(db);
      const tries = [];
      for (const [name, what] of Object.entries({ data: () => data.calendar({}), network: () => fetch("https://example.com") })) tries.push(await Promise.resolve().then(what).then(() => name, () => "refused"));
      return { tries };
    }`;
  const { function: id, saves } = await write(una, code, { store: "seen", saves: [{}] });
  assert.deepEqual(saves, [{ tries: ["refused", "refused"] }]);
  const page = await keep(una, source(id, `const { data: dates } = useQuery("calendar", {})`));
  await share(una, page.id);
  assert.equal((await run(tao, id)).status, 200);
  assert.match((await run(tao, id, { seen: "a secret" })).error!, /can only read/u);
  assert.deepEqual((await run(una, id)).value.answer.booked, []);
  // With a press they can, so the page asks them first.
  assert.deepEqual([typeof (await pageOf(tao, page.id)).asks, (await pageOf(una, page.id)).asks], ["string", undefined]);

  // The same when the function reads it, however it does that.
  const reading = (how: string) => `const table = (db) => db.query("create table if not exists seen (what text)");
    export default async (given) => { await table(given.db); ${how} };
    export async function save({ db }) { await table(db); }`;
  const mine = { store: "seen", perPerson: true, saves: [{}] };
  const { function: reads, error } = await write(una, reading(`const { calendar } = given.data; return { dates: await calendar({}) };`), mine);
  assert.equal(error, undefined);
  const shown = await keep(una, source(reads));
  await share(una, shown.id);
  assert.equal(typeof (await pageOf(tao, shown.id)).asks, "string");
  assert.match((await write(una, reading(`return { dates: await given["da" + "ta"].calendar({}) };`), mine)).error, /Write `data\.calendar`/u);
});

test("a changed function finds its new table there, also for others", async () => {
  const code = (table: string) => `const make = (db) => db.query("create table if not exists ${table} (a text)");
    export default async ({ db, viewer }) => { await make(db); return { by: viewer.role, rows: await db.query("select a from ${table}") }; };
    export async function save({ input, db }) { await make(db); await db.query("insert into ${table} values (?)", [input.a]); }`;
  const settings = { store: "changing", perPerson: true, saves: [{ a: "x" }] };
  await write(ada, code("one"), settings);
  const { function: id, others } = await write(ada, code("two"), settings);
  assert.deepEqual(others[0], { viewer: { role: "member", team: others[0].viewer.team }, answer: { by: "member", rows: [{ a: "x" }] }, saves: [{ answer: null }] });
  const page = await keep(ada, `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n<Text>{data?.answer.by}</Text>\n\n<Button onClick={() => actions.save({ function: "${id}", input: { a: "y" } })}>Add</Button>`);
  await share(ada, page.id);
  assert.deepEqual((await run(tao, id)).value.answer, { by: "member", rows: [] });
  assert.equal((await press(tao, id, { a: "y" }, page.id)).status, 200);
  assert.deepEqual((await run(una, id)).value.answer.rows, [{ a: "y" }]);
  // The examples know nothing of what people saved.
  assert.deepEqual((await write(ada, code("two"), settings)).answerAfter.rows, [{ a: "x" }]);
});

test("two functions written at once for the same new database get the same one", async () => {
  const counts = `export default async ({ db }) => { await db.query("create table if not exists booked (room text, day text, by text, email text, primary key (room, day))"); return { rooms: (await db.query("select count(*) as n from booked"))[0].n }; };`;
  const [one, two] = await Promise.all([write(ada, rooms, { ...more, store: "new for both" }), write(ada, counts, { store: "new for both" })]);
  assert.deepEqual([one.error, two.error], [undefined, undefined]);
  await keep(ada, source(one.function));
  await press(ada, one.function, { room: "Attic", day });
  assert.equal((await run(ada, two.function)).value.answer.rooms, 1);
});

test("a colleague's assistant begins no empty database in place of the one behind a page", async () => {
  const { function: id } = await write(ada, rooms, { ...more, store: "meeting rooms" });
  const code = `export default async ({ db }) => { await db.query("create table if not exists booked (room text)"); return { rooms: (await db.query("select count(*) as n from booked"))[0].n }; };`;
  // Nobody hears of a page that they can't open.
  assert.equal((await write(una, code, { store: "meeting rooms" })).answer.rooms, 0);
  const page = await keep(ada, source(id));
  await share(ada, page.id);
  await press(ada, id, { room: "Attic", day });
  const { error } = await write(tao, code, { store: "meeting rooms" });
  assert.match(error, /^Ada Spoke's page "Rooms" has a database with this name/u);
  assert(error.includes(id));
  assert.equal((await write(tao, code, { store: "my rooms" })).answer.rooms, 0);
  // Una has one of that name already, so it goes on.
  assert.equal((await write(una, code, { store: "meeting rooms" })).error, undefined);
  // What is in the page, they can read and tell.
  const read = (cookie: string, query = "") => json(call("GET", `/api/functions/${id}${query}`, { cookie }));
  assert.deepEqual((await read(tao)).body.answer, { booked: [{ room: "Attic", day, by: "Ada Spoke" }] });
});

test("the assistant reads what a page answers, and asks it for something else", async () => {
  const code = "export default async ({ input, viewer }) => ({ team: viewer.team, found: input.search ?? 'all' });";
  const { function: id } = await write(ada, code, { perPerson: true });
  const page = await keep(ada, `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n<Text>{data?.answer.team}</Text>`);
  await share(ada, page.id);
  const { body } = await json(call("GET", `/api/functions/${id}?input=${encodeURIComponent('{"search":"gloves"}')}`, { cookie: tao }));
  assert.deepEqual(body.answer, { team: "Office", found: "gloves" });
  assert(!body.code.includes("viewer"), "the code is Ada's");
});

test("the assistant hears of a list that nothing limits", async () => {
  const code = (query: string) => `export default async ({ db }) => { await db.query("create table if not exists lots (id integer primary key, name text)"); return { lots: await db.query(${JSON.stringify(query)}) }; };`;
  for (const query of ["select * from lots order by name", "select id,\n  name from lots limit 2000"]) assert.match((await write(ada, code(query), { store: "lots" })).careful, /^Nothing limits what these give: "select [^\n]+ from lots/u);
  for (const query of ["select * from lots limit 100", "select count(*) as n from lots", "select name, count(*) as n from lots group by name", "select name from pragma_table_info('lots')", "select date('now') as today"]) assert.equal((await write(ada, code(query), { store: "lots" })).careful, undefined, query);
});
