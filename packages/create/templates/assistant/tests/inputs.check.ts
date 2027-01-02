import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { before } from "node:test";
import { call, cookieOf, member } from "./app.ts";
import { signedIn } from "./browser.ts";

const { db } = await import("../lib/db.ts");
const { shortcuts } = await import("../agents/assistant/inputs.ts");
const { arrival, dataInput } = await import("../lib/schema.ts");
const { GET: getShortcut } = await import("../app/shortcuts/[name]/route.ts");
const { uiPages } = await import("@little-ui/react/chat");
const pagesOf = uiPages("/api/ui");

let ada = "", tao = "";
before(async () => {
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao")).cookie;
});

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json().catch(() => undefined) as any }; };
const make = async (more: object = {}, cookie = ada) => (await json(call("POST", "/api/inputs", { cookie, body: { name: "Payments", from: "Apple Pay", steps: ["Paste the address."], ...more } }))).body;
const state = async (id: string, cookie = ada) => json(call("GET", `/api/inputs/${id}`, { cookie }));
/** As the assistant reads it. */
const came = async (id: string) => (await json(call("GET", `/api/inputs/${id}?came`, { cookie: ada }))).body;
const address = async (id: string, method: "GET" | "POST" = "GET", cookie = ada) => json(call(method, `/api/inputs/${id}/address`, { cookie }));
const write = async (code: string, more: object) => (await json(call("POST", "/api/functions", { cookie: ada, body: { title: "Payments", code, ...more } }))).body;
const run = async (cookie: string, id: string) => (await json(call("POST", "/api/ui", { cookie, body: { type: "query", source: "run", query: { function: id, turn: Math.random() } } }))).body;
const rows = async (id: string) => (await run(ada, id)).value.answer.rows;
const keep = (id: string, page?: string) => signedIn.run(ada, () => pagesOf.save({ ...page && { id: page }, title: "Expenses", source: `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n{data && <Text>{data.answer.rows.length}</Text>}` }));
const receivesOf = async (cookie: string, page: string) => (await json(call("GET", `/api/pages/${page}`, { cookie }))).body.runs[0].receives;
/** As a phone does: with the address alone, no cookie and no origin. */
const arrive = (path: string, body: unknown) => json(call("POST", path, { body, origin: "" }));
const sendAs = async (path: string, body: BodyInit, type?: string) => { const sent = new Response(body); return json(call("POST", path, { origin: "", file: await sent.blob(), headers: { "content-type": type ?? sent.headers.get("content-type") ?? "" } })); };
/** What waited is taken in beside the saving. */
const settled = async (id: string, most: number) => { for (let tries = 0; tries < 100; tries++) { const now = await rows(id); if (now.length === most) return now; await new Promise(resolve => setTimeout(resolve, 50)); } assert.fail("It still waits."); };

// The function is the one of the skill, with a default of its own.
const [, receiving] = /```ts\n([\s\S]*?)```/u.exec(readFileSync("agents/assistant/skills/inputs/SKILL.md", "utf8"))!;
const code = `${receiving}
export default async ({ db }) => { await table(db); return { rows: await db.query("select merchant, amount, currency, card, at from payments order by id limit 100") }; };`;
const coffee = { amount: "NT$1,285.50", merchant: "LOUISA 路易莎", card: "Visa", name: "LOUISA 路易莎", at: "2027-01-02T12:41:07+08:00" };

test("a payment goes from the phone to the page, and the address can do nothing else", async () => {
  const { id, ...made } = await make();
  assert.deepEqual([made.on, made.came, made.page], [true, 0, undefined]);
  const fn = await write(code, { store: "payments", receives: { input: id, examples: [coffee, { ...coffee, amount: "" }] } });
  assert.deepEqual([fn.error, fn.arrived], [undefined, { tried: 0 }]);
  assert.deepEqual(fn.answerAfter.rows.map(({ amount }: any) => amount), [1285.5, null]);
  const page = await keep(fn.function);
  // Nothing of the examples stayed.
  assert.deepEqual(await rows(fn.function), []);

  const { body: { path } } = await address(id), key = path.split("/").at(-1);
  assert.match(path, /^\/api\/arrivals\/[\w-]{32}$/u);
  assert(!JSON.stringify(db().select().from(dataInput).all()).includes(key), "the database has no key that somebody could read");
  for (const seen of [made, await came(id), await receivesOf(ada, page.id)]) assert(!JSON.stringify(seen).includes(key), "the assistant never sees it");
  assert.deepEqual(await arrive(path, coffee), { status: 200, body: { taken: true } });
  // No answer came, so the phone sends it again. Another one of the same price is another one.
  assert.deepEqual(await arrive(path, coffee), { status: 200, body: { taken: true } });
  await arrive(path, { ...coffee, at: "2027-01-02T15:02:30+08:00" });
  assert.deepEqual((await rows(fn.function)).map(({ merchant, amount, at }: any) => [merchant, amount, new Date(at).toISOString()]), [["LOUISA 路易莎", 1285.5, "2027-01-02T04:41:07.000Z"], ["LOUISA 路易莎", 1285.5, "2027-01-02T07:02:30.000Z"]]);
  // A run by hand has empty texts.
  assert.equal((await arrive(path, { amount: "", merchant: "", card: "", name: "", at: "2027-01-02T16:00:00+08:00" })).status, 200);
  assert.equal((await rows(fn.function)).length, 2);

  assert.equal((await arrive(path.slice(0, -1) + (path.endsWith("A") ? "B" : "A"), coffee)).status, 401);
  // A new address ends the one before, and so does switching it off.
  const { body: { path: next } } = await address(id, "POST");
  assert.equal((await arrive(path, { ...coffee, at: "a" })).status, 401);
  assert.equal((await arrive(next, { ...coffee, at: "b" })).status, 200);
  await call("DELETE", `/api/inputs/${id}/address`, { cookie: ada });
  assert.equal((await arrive(next, { ...coffee, at: "c" })).status, 401);
  assert.deepEqual([(await address(id)).body, (await state(id)).body.on], [{}, false]);

  // Others who can open the page see what it shows them, and nothing about the input.
  await call("PATCH", `/api/pages/${page.id}`, { cookie: ada, body: { shared: { everyone: true, teams: [], people: [] } } });
  assert.deepEqual(await receivesOf(tao, page.id), { name: "Payments", from: "Apple Pay" });
  assert.deepEqual([(await state(id, tao)).status, (await address(id, "GET", tao)).status, (await address(id, "POST", tao)).status], [404, 404, 404]);
  // Once the page is gone, nobody would see what comes.
  await call("DELETE", `/api/pages/${page.id}`, { cookie: ada });
  assert.equal((await state(id)).status, 404);
  assert.equal(db().select().from(arrival).all().length, 0);
});

test("the input is there before the format is known, and what came first is taken in", async () => {
  const { id } = await make({ name: "Weight", from: "my scale" }), { body: { path } } = await address(id);
  const weight = `export async function receive({ input, at, db }) {
  const kilos = parseFloat(String(input.text ?? input.value?.[0]?.kg).replace(",", "."));
  if (Number.isNaN(kilos)) throw new Error("It has no weight in it.");
  await db.query("insert into weights (kilos, at) values (?, ?)", [kilos, at]);
}
export default async ({ db }) => { await db.query("create table if not exists weights (id integer primary key, kilos real, at integer)"); return { rows: await db.query("select kilos, at from weights order by id limit 100") }; };`;
  assert.match((await write(weight, { store: "weight", receives: { input: id } })).error, /Nothing came into this input yet/u);
  // Words, a list and a form, as they came.
  const words = (body: string, type = "text/plain") => sendAs(path, body, type);
  assert.deepEqual([(await words("72,4 kg")).status, (await arrive(path, [{ kg: 71.9 }])).status, (await words("note=hello", "application/x-www-form-urlencoded")).status], [202, 202, 202]);
  assert.match((await words("hello")).body.message, /waits for a page/u);
  assert.deepEqual((await came(id)).arrived.map(({ what, waits }: any) => [what, waits]), [[{ text: "hello" }, true], [{ note: "hello" }, true], [{ value: [{ kg: 71.9 }] }, true], [{ text: "72,4 kg" }, true]]);

  const fn = await write(weight, { store: "weight", receives: { input: id } });
  assert.deepEqual(fn.arrived, { tried: 4, refused: [{ what: { note: "hello" }, error: "It has no weight in it." }, { what: { text: "hello" }, error: "It has no weight in it." }] });
  assert.deepEqual(fn.answerAfter.rows.map(({ kilos }: any) => kilos), [72.4, 71.9]);
  const page = await keep(fn.function);
  const taken = await settled(fn.function, 2);
  assert.deepEqual(taken.map(({ kilos }: any) => kilos), [72.4, 71.9]);
  // It goes by when it came, and not by when the page took it.
  assert.equal(taken[0].at, db().select().from(arrival).all().find(({ input }) => input === id)!.at.getTime());
  const now = (await state(id)).body;
  assert.deepEqual([now.came, now.waits, now.problem, now.page, now.last], [4, 2, "It has no weight in it.", { id: page.id, title: "Expenses" }, { text: "hello" }]);

  // What it couldn't read keeps nothing else back. Whoever sends hears no word of the page's own.
  assert.equal((await words("73 kg")).status, 200);
  const unread = await words("?");
  assert.equal(unread.status, 202);
  assert(!unread.body.message.includes("weight"));
  // A better one takes the rest in, with the same address, once it is in the page.
  const better = await write(weight.replace('if (Number.isNaN(kilos)) throw new Error("It has no weight in it.");', "if (Number.isNaN(kilos)) return;"), { store: "weight", receives: { input: id } });
  assert.deepEqual(better.arrived, { tried: 6 });
  assert.equal((await state(id)).body.waits, 3);
  await keep(better.function, page.id);
  assert.equal((await words("74 kg")).status, 200);
  const after = (await state(id)).body;
  assert.deepEqual([after.waits, after.problem], [0, undefined]);
  assert.deepEqual((await rows(better.function)).map(({ kilos }: any) => kilos), [72.4, 71.9, 73, 74]);
});

test("only text comes in", async () => {
  const { id } = await make(), { body: { path } } = await address(id);
  const form = new FormData();
  form.set("photo", new Blob([new Uint8Array([255, 216, 255])]), "photo.jpg");
  assert.equal((await sendAs(path, form)).status, 415);
  assert.equal((await sendAs(path, new Uint8Array([255, 216, 255, 0]))).status, 415);
  assert.equal((await arrive(path, { text: "x".repeat(1_000_000) })).status, 413);
  assert.equal((await came(id)).came, 0);
});

test("the assistant hears what is missing", async () => {
  const { id } = await make(), receives = { input: id, examples: [coffee] };
  assert.match((await write(code, { store: "others" })).error, /exports `receive`/u);
  assert.match((await write("export default () => ({ rows: [] });", { store: "others", receives })).error, /exports a function `receive`/u);
  assert.match((await write(code.replace("await table(db);", "await table(db); throw new Error('No.');"), { store: "others", receives })).error, /`receive` with example 1: No\./u);
  const { id: theirs } = await make({}, tao);
  assert.match((await write(code, { store: "others", receives: { input: theirs, examples: [coffee] } })).error, /This person has no input/u);
  // Its words can change, and the address stays.
  const { body: { path } } = await address(id);
  assert.equal((await make({ input: id, name: "Spending" })).name, "Spending");
  assert.equal((await address(id)).body.path, path);
  assert((await json(call("GET", "/api/inputs", { cookie: ada }))).body.inputs.some(({ name }: any) => name === "Spending"));
});

test("a shortcut that comes with the app is there, and signed", async () => {
  for (const shortcut of shortcuts) {
    const sent = await getShortcut(new Request("http://app"), { params: Promise.resolve({ name: shortcut }) }), file = Buffer.from(await sent.arrayBuffer());
    // An iPhone refuses a file without Apple's signature. Such a file is an encrypted archive, which begins with these letters.
    assert.equal(file.toString("latin1", 0, 4), "AEA1", shortcut);
    assert.equal((await make({ shortcut })).shortcut, shortcut);
  }
  assert.equal((await getShortcut(new Request("http://app"), { params: Promise.resolve({ name: "../brand" }) })).status, 404);
  const { id } = await make({ shortcut: "payments" });
  assert.equal((await make({ input: id })).shortcut, undefined);
  assert.equal((await json(call("POST", "/api/inputs", { cookie: ada, body: { name: "Payments", from: "Apple Pay", steps: ["Add it."], shortcut: "other" } }))).status, 400);
});
