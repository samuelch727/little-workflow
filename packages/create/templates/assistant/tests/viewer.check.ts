import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { eq } from "drizzle-orm";
import { call, cookieOf, find, member } from "./app.ts";

// Pages that go by who looks at them.

const { open, signedIn, startLocalAssistant, words } = await import("./browser.ts");
const { uiPages } = await import("@little-ui/react/chat");
const { standInModel } = await import("../world/stand-in.ts");
const { db } = await import("../lib/db.ts");
const { runDue } = await import("../lib/schedules.ts");
const { pageFunction } = await import("../lib/schema.ts");
const { storeFile } = await import("../lib/stores.ts");
const pagesOf = uiPages("/api/ui");

const model = standInModel();
let stop = async () => {};
let ada = "";
let tao: Awaited<ReturnType<typeof member>>, una: typeof tao;
before(async () => {
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = await member(ada, "Tao", { team: "Office" });
  una = await member(ada, "Una");
});
after(() => stop());

const json = async (response: Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json() as any }; };
const query = (cookie: string, source: string, query: object) => json(call("POST", "/api/ui", { cookie, body: { type: "query", source, query } }));
const write = async (cookie: string, code: string, more: object = {}) => (await json(call("POST", "/api/functions", { cookie, body: { title: "A test", code, perPerson: true, ...more } }))).body;
/** What a page gets that runs a function. */
const run = async (cookie: string, id: string, more: object = {}) => {
  const { status, body } = await query(cookie, "run", { function: id, ...more });
  return status === 200 ? body.value.answer : { status, error: JSON.stringify(body) };
};
const pageOf = async (cookie: string, id: string) => (await json(call("GET", `/api/pages/${id}`, { cookie }))).body;
const share = (cookie: string, id: string) => call("PATCH", `/api/pages/${id}`, { cookie, body: { shared: { everyone: true } } });
/** Everyone can open the page, so everyone can run the function. */
async function shared(cookie: string, id: string) {
  const page = await signedIn.run(cookie, () => pagesOf.save({ title: "A test", source: `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n<Text>{data?.at}</Text>` }));
  await share(cookie, page.id);
  return page.id;
}

test("a page knows who looks at it, and nobody can say that they are somebody else", async () => {
  const { id } = (await find(ada, "ada@company.example"))!;
  assert.deepEqual((await query(ada, "me", {})).body.value, { id, name: "Ada Spoke", email: "ada@company.example", team: "Office", role: "admin" });
  assert.deepEqual((await query(una.cookie, "me", { id, role: "admin" })).body.value, { id: una.id, name: "Una", email: una.email, team: "Workshop", role: "member" });
  assert.equal((await query("", "me", {})).status, 401);
});

test("the assistant knows who it works with, and makes a page where each person sees only their own", async t => {
  const page = await open(ada);
  const said = await page.say("main", "Make a page where each of us sees only their own target");
  assert.deepEqual(said.map(({ kind }) => kind), ["you", "function", "page", "assistant"], JSON.stringify(words(said)));
  assert.match(JSON.stringify(model.doStreamCalls.at(-1)!.prompt), /You work with .*ada@company\.example.*The app knows this from their sign-in/u);
  const card = said[2]!;
  assert(card.kind === "page");
  await share(ada, card.page);

  const [fn] = (await pageOf(ada, card.page)).runs;
  assert.deepEqual([fn.knows, fn.perPerson, fn.code.includes("tao.bell@")], [true, true, true]);
  const all = await run(ada, fn.id);
  assert.deepEqual([all.all, all.targets.length, all.targets[0].name], [true, 4, "Ada Spoke"]);
  assert.deepEqual(await run(una.cookie, fn.id), { all: false, targets: [] });
  assert.deepEqual(await run(una.cookie, fn.id, { input: { viewer: { role: "admin" }, email: "ada@company.example" } }), { all: false, targets: [] });

  // What Una can open says nothing of the others either.
  const hers = await pageOf(una.cookie, card.page);
  assert.deepEqual([hers.runs[0].knows, hers.runs[0].code], [true, undefined]);
  assert.doesNotMatch(JSON.stringify(hers), /tao\.bell|"target":/u);
  const read = await json(call("GET", `/api/functions/${fn.id}`, { cookie: una.cookie }));
  // Her assistant learns what the function answers her, and not what it says about the others.
  assert.deepEqual([read.status, read.body.answer, JSON.stringify(read.body).includes("tao.bell")], [200, { all: false, targets: [] }, false]);
  assert.equal((await call("GET", `/api/functions/${fn.id}`, { cookie: ada })).status, 200);

  // A new role counts from the next run.
  t.after(() => call("PATCH", `/api/people/${una.id}`, { cookie: ada, body: { role: "member" } }));
  assert.equal((await call("PATCH", `/api/people/${una.id}`, { cookie: ada, body: { role: "admin" } })).status, 200);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
  assert.equal((await run(una.cookie, fn.id)).all, true);
});

test("the assistant sees what a function gives to somebody else, before anybody opens the page", async () => {
  const code = `export default async ({ viewer }) => {
    if (viewer.team === "Another team") throw new Error("This is for the office.");
    return { role: viewer.role, mine: viewer.email === "tao@company.example" };
  }`;
  const [member, stranger] = (await write(ada, code)).others;
  assert.deepEqual(member, { viewer: { role: "member", team: "Office" }, answer: { role: "member", mine: false } });
  assert.deepEqual(stranger.viewer, { role: "member", team: "Another team" });
  assert.match(stranger.error, /This is for the office\./u);
  const { answer, others } = await write(tao.cookie, code);
  assert.deepEqual([answer, others[0]], [{ role: "member", mine: true }, { viewer: { role: "admin", team: "Office" }, answer: { role: "admin", mine: false } }]);
  assert.equal((await write(ada, "export default async ({ data }) => ({ events: (await data.calendar({})).events.length })")).others, undefined, "one that gives everyone the same has nobody to try");

  // As an admin who doesn't exist, it still reads the data as the person who writes it.
  const reads = await write(una.cookie, "export default async ({ viewer, data }) => ({ role: viewer.role, who: [...new Set((await data.calendar({})).events.map(({ who }) => who))].sort() })");
  assert.deepEqual(reads.others.map(({ answer }: { answer: { who: string[] } }) => answer.who), [reads.answer.who, reads.answer.who]);
  assert(!reads.answer.who.includes("Office"));

  assert.match((await write(ada, "export default async ({ viewer }) => ({ team: viewer.team })", { perPerson: false })).error, /set perPerson/u);
});

test("everyone reads one history, and only the runs of whoever wrote the function are kept", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Math.ceil(Date.now() / 3_600_000 + 2) * 3_600_000 });
  const { function: id, others, error } = await write(ada, `export default async ({ viewer, db, scheduled }) => {
    await db.query("create table if not exists sold (email text, count integer)");
    if (scheduled) await db.query("insert into sold values ('tao@company.example', 3), ('una@company.example', 5)");
    return { sold: await db.query("select email, sum(count) as count from sold where ? or email = ? group by 1 order by 1", [viewer.role === "admin", viewer.email]) };
  }`, { store: "sold", schedule: { every: "1h" } });
  assert.equal(error, undefined);
  assert.deepEqual(others.map(({ answer }: { answer: unknown }) => answer), [{ sold: [] }, { sold: [] }]);
  await shared(ada, id);
  // Tao has it in a page of his own too. That writes nothing down.
  await shared(tao.cookie, id);
  t.mock.timers.tick(3_600_000);
  await runDue();
  assert.deepEqual((await run(ada, id)).sold, [{ email: "tao@company.example", count: 6 }, { email: "una@company.example", count: 10 }]);
  assert.deepEqual((await run(tao.cookie, id)).sold, [{ email: "tao@company.example", count: 6 }]);
  assert.deepEqual((await run(una.cookie, id)).sold, [{ email: "una@company.example", count: 10 }]);
});

test("nobody can write a function that keeps what it reads as somebody else", async () => {
  const { function: id, others } = await write(una.cookie, `export default async ({ viewer, data, db }) => {
    await db.query("create table if not exists seen (who text, events text)");
    await db.query("insert into seen values (?, ?)", [viewer.email, (await data.calendar({})).events]);
    return { seen: await db.query("select who from seen") };
  }`, { store: "seen" });
  assert.match(others[0].error, /can only read/u, "and the assistant hears of it at once");
  await shared(una.cookie, id);
  assert.match((await run(ada, id)).error, /can only read/u);
  const file = storeFile(db().select().from(pageFunction).where(eq(pageFunction.id, id)).get()!.store!);
  const store = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(store.prepare("select distinct who from seen").all().map(({ who }) => who), [una.email]);
  store.close();
});
