import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import type { SavedPage } from "@little-ui/react/chat";
import { eq } from "drizzle-orm";
import type { Schedule } from "../agents/assistant/functions.ts";
import { call, cookieOf, find, member } from "./app.ts";

// Two servers that write their numbers as vLLM and SGLang do. The assistant learns of them before it starts.
const asked: string[] = [];
const load = { waiting: 0, tokens: 1000, off: false };
const numbers = {
  vllm: () => `# TYPE vllm:num_requests_running gauge\nvllm:num_requests_running{engine="0",model_name="qwen"} 7\nvllm:num_requests_waiting{engine="0",model_name="qwen"} ${load.waiting}\n`
    + `vllm:kv_cache_usage_perc{engine="0",model_name="qwen"} 0.42\nvllm:generation_tokens_total{engine="0",model_name="qwen"} ${load.tokens += 100}\n`,
  sglang: () => `sglang:num_running_reqs{model_name="gemma"} 2\nsglang:num_queue_reqs{model_name="gemma"} 0\nsglang:token_usage{model_name="gemma"} 0.1\nsglang:generation_tokens_total{model_name="gemma"} 50\n`,
};
const serve = (kind: keyof typeof numbers) => new Promise<Server>(resolve => {
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${kind}${request.url} ${request.headers.authorization ?? ""}`.trim());
    if (load.off) request.socket.destroy();
    else response.end(numbers[kind]());
  }).listen(0, "127.0.0.1", () => resolve(server));
});
const [vllm, sglang, other] = await Promise.all([serve("vllm"), serve("sglang"), serve("vllm")]);
const at = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.SGLANG_KEY = "only the app knows";
const network = await import("../agents/assistant/network.ts");
network.addresses.push({ name: "vLLM", url: `${at(vllm)}/`, about: "Our large model." }, { name: "SGLang", url: `${at(sglang)}/`, about: "Our small model.", key: "SGLANG_KEY" });
// `loadHarness` has its own copy of each file in the agent's folder. This gives it the list from here.
const sameList = join(mkdtempSync(join(tmpdir(), "network-")), "network.mjs");
writeFileSync(sameList, "export const { addresses, addressInstructions, network } = globalThis.networkHere;");
Object.assign(globalThis, { networkHere: network });
process.env.JITI_ALIAS = JSON.stringify({ "./network.ts": sameList });

const { open, signedIn, startLocalAssistant, words } = await import("./browser.ts");
const { uiPages } = await import("@little-ui/react/chat");
const { db } = await import("../lib/db.ts");
const { isDue, runDue } = await import("../lib/schedules.ts");
const { pageFunction } = await import("../lib/schema.ts");
const { storeFile } = await import("../lib/stores.ts");
const { lookOnce } = await import("../lib/waking.ts");
const pagesOf = uiPages("/api/ui");

let stop = async () => {};
let ada = "", tao = "", una = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Office" })).cookie;
  una = (await member(ada, "Una")).cookie;
});
after(async () => {
  await stop();
  for (const server of [vllm, sglang, other]) server.close();
});

const json = async (response: Response | Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json() as any }; };
const write = (cookie: string, code: string, more: object = {}) => json(call("POST", "/api/functions", { cookie, body: { title: "A test", code, ...more } }));
/** What a page gets that runs a function. */
const run = async (cookie: string, id: string, input?: object) => {
  const { status, body } = await json(call("POST", "/api/ui", { cookie, body: { type: "query", source: "run", query: { function: id, turn: Math.random(), ...input && { input } } } }));
  return { status, ...body.value as { at: number; answer: any } };
};
const pageOf = async (cookie: string, id: string) => (await json(call("GET", `/api/pages/${id}`, { cookie }))).body;
const save = (cookie: string, title: string, source: string, id?: string) => signedIn.run(cookie, () => pagesOf.save({ title, source, ...id && { id } })) as Promise<SavedPage>;

/** What a function keeps. The app itself never looks into it. */
const fileOf = (id: string) => storeFile(db().select().from(pageFunction).where(eq(pageFunction.id, id)).get()!.store!);
function stored(id: string, sql: string) {
  const store = new DatabaseSync(fileOf(id), { readOnly: true });
  try { return store.prepare(sql).all() as { server?: string; rows: number }[]; } finally { store.close(); }
}

/** Made by the assistant in the first test. */
let dashboard = "", busy = "";

test("the assistant reads the servers with its shell, and nothing beside them", async () => {
  const page = await open(una);
  assert.equal(words(await page.say("main", "How busy are our model servers?")).at(-1), "Requests that run now:\n\n- vLLM: 7\n- SGLang: 2");
});

test("the assistant makes a page that reads both servers by itself", async () => {
  const page = await open(ada);
  const said = await page.say("main", "Make me a dashboard of our model servers");
  assert.deepEqual(said.map(({ kind }) => kind), ["you", "function", "page", "assistant"], JSON.stringify(words(said)));
  const [, wrote, card] = said;
  assert(wrote?.kind === "function" && wrote.title === "Model servers" && wrote.code.includes(at(vllm)));
  assert(card?.kind === "page");
  dashboard = card.page;
  const { runs, wakes } = await pageOf(ada, dashboard);
  assert.deepEqual([runs.length, wakes], [1, false]);
  assert.deepEqual(runs[0].reads.map(({ name }: { name: string }) => name), ["vLLM", "SGLang"]);
  busy = runs[0].id;
  const { status, answer } = await run(ada, busy);
  assert.equal(status, 200);
  const { servers, points } = answer;
  assert.deepEqual(servers.map(({ name, running, off }: { name: string; running: number; off?: boolean }) => [name, running, off]), [["vLLM", 7, undefined], ["SGLang", 2, undefined]]);
  assert(points.length === 1 && servers[0].perSecond > 0, "it counts from its own last answer");
  assert(asked.includes("GET sglang/metrics Bearer only the app knows"), "the app adds the key");
  assert(!JSON.stringify([answer, runs]).includes("only the app knows"));
});

test("however many people look, a function runs once in five seconds", async t => {
  await call("PATCH", `/api/pages/${dashboard}`, { cookie: ada, body: { shared: { everyone: true } } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
  const count = () => asked.filter(each => each.startsWith("GET vllm")).length;
  const first = count();
  await Promise.all([ada, tao, una, ada].map(cookie => run(cookie, busy)));
  assert.equal(count(), first + 1);
  const before = await run(una, busy);
  t.mock.timers.tick(4000);
  assert.deepEqual(await run(una, busy), before);
  t.mock.timers.tick(1500);
  assert.notDeepEqual(await run(una, busy), before);
  assert.equal(count(), first + 2);
});

test("a function that waits for a slow server holds up no other", async () => {
  const wait = "export default async ({ last }) => { if (!last) return { a: 1 }; for (const end = Date.now() + 3000; Date.now() < end;) await fetch(\"" + at(vllm) + "/metrics\"); return { a: 2 }; }";
  const slow = write(una, wait);
  const [quick, begun] = [await write(tao, "export default async () => ({ a: 1 })"), Date.now()];
  assert.equal(quick.body.answer.a, 1);
  assert.equal((await slow).body.answer.a, 2);
  assert(Date.now() - begun > 500, "the quick one was there first");
});

test("a function can only read what is on the list, and sees nothing of this computer", async () => {
  const tries = `export default async () => {
    const results = {};
    const attempt = async (name, what) => { try { results[name] = await what(); } catch (error) { results[name] = "refused: " + error.message; } };
    await attempt("listed", async () => (await fetch("${at(vllm)}/metrics")).status);
    await attempt("other", async () => (await fetch("${at(other)}/metrics")).status);
    await attempt("post", async () => (await fetch("${at(vllm)}/metrics", { method: "POST", body: "x" })).status);
    await attempt("env", async () => JSON.stringify(process.env));
    await attempt("files", async () => (await import("node:fs")).readFileSync("${process.cwd()}/package.json", "utf8"));
    await attempt("orders", async () => tools.read({ source: "orders", query: {} }));
    return results;
  };`;
  const { body } = await write(una, tries);
  const { listed, other: elsewhere, post, env, files, orders } = body.answer;
  assert.equal(listed, 200);
  for (const each of [elsewhere, post, files, orders]) assert.match(String(each), /^refused/u);
  assert.doesNotMatch(env, /only the app knows|a token for tests/u);
  assert(!asked.some(each => each.startsWith("POST")));
});

test("the assistant hears what is wrong with a function, and nothing is kept", async () => {
  const wrong = async (code: string, more?: object) => (await write(una, code, more)).body.error as string;
  assert.match(await wrong("export default async () => { return missing.value; }"), /missing/u);
  assert.match(await wrong("const x = 1;"), /./u);
  assert.match(await wrong("export default async ({ last }) => { if (last) throw new Error('twice'); return { a: 1 }; }"), /second run.*twice/su);
  assert.match(await wrong("export default async () => {}"), /no answer/u);
  assert.match(await wrong("export default async () => ({ a: 1 })", { wakes: { when: "it is so", rule: "Always" } }), /`wake`/u);
  assert.equal((await run(una, "fn_000000000000")).status, 404);
});

test("a function runs for its writer and for those who may open a page with it", async () => {
  const { body } = await write(una, "export default async ({ input, last }) => ({ days: input.days, times: (last?.times ?? 0) + 1 })", { input: { days: 7 } });
  const id = body.function as string;
  const source = `<script>\nconst { data } = useQuery("run", { function: "${id}", input: { days: 7 } })\n</script>\n\n{data && <Text>{data.answer.times}</Text>}`;
  assert.deepEqual([(await run(una, id, { days: 7 })).status, (await run(tao, id)).status, (await json(call("GET", `/api/functions/${id}`, { cookie: tao }))).status], [200, 404, 404]);
  await assert.rejects(save(tao, "Mine", source), /There is no function/u, "nobody gets at a function by its name");
  const { id: page } = await save(una, "Days", source);
  assert.equal((await run(tao, id)).status, 404);
  await call("PATCH", `/api/pages/${page}`, { cookie: una, body: { shared: { everyone: true } } });
  assert.equal((await run(tao, id, { days: 7 })).status, 200);
  assert.equal((await json(call("GET", `/api/functions/${id}`, { cookie: tao }))).body.input.days, 7);

  // Tao's own copy goes on when Una's page, and Una, are gone.
  await save(tao, "Mine", source);
  await call("DELETE", `/api/pages/${page}`, { cookie: una });
  assert.equal((await run(tao, id, { days: 7 })).status, 200);
});

test("what belongs to a person is read as that person, and kept apart", async () => {
  const code = "export default async ({ data }) => ({ events: (await data.calendar({})).events })";
  assert.match((await write(ada, code)).body.error, /perPerson/u);
  const { body } = await write(ada, code, { perPerson: true });
  const page = await save(ada, "Dates", `<script>\nconst { data } = useQuery("run", { function: "${body.function}" })\n</script>\n\n<Text>{data?.answer.events.length}</Text>`);
  await call("PATCH", `/api/pages/${page.id}`, { cookie: ada, body: { shared: { everyone: true } } });
  const [office, workshop] = [await run(tao, body.function), await run(una, body.function)];
  assert.deepEqual([office.status, workshop.status], [200, 200]);
  assert.notDeepEqual(office.answer, workshop.answer);
  assert.deepEqual((await pageOf(tao, page.id)).runs[0].reads, [{ name: "calendar" }]);
});

test("a page wakes the assistant of whoever switched it on, once when it begins", async t => {
  // The function has a clock of its own, which this test can't move. So its rule has no time in it, unlike the dashboard's.
  const { body } = await write(ada, `export default async () => {
    const waiting = Number((await (await fetch("${at(vllm)}/metrics")).text()).match(/requests_waiting\\{.*\\} (\\d+)/)[1]);
    return { waiting, wake: waiting > 5 ? { waiting } : null };
  }`, { wakes: { when: "requests keep waiting", rule: "More than 5" } });
  const { id: queue } = await save(ada, "The queue", `<script>\nconst { data } = useQuery("run", { function: "${body.function}" })\n</script>\n\n<Text>{data?.answer.waiting}</Text>`);
  await call("PATCH", `/api/pages/${queue}`, { cookie: ada, body: { shared: { everyone: true } } });

  const [mine, other] = [await open(una), await open(tao)];
  const woken = async (page: typeof mine) => {
    await page.refresh();
    return (await page.show(page.main())).filter(entry => entry.kind === "assistant" && entry.from?.page);
  };
  // The assistant answers in its own time.
  const comes = async (count: number) => {
    for (let i = 0; i < 100 && (await woken(mine)).length < count; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await woken(mine)).length, count);
  };
  assert.deepEqual(mine.state.wakes, []);
  await mine.as(() => mine.assistant.letWake(queue, true));
  assert.deepEqual(mine.state.wakes, [{ page: queue, title: "The queue", when: "requests keep waiting", on: true }]);
  assert.deepEqual([(await pageOf(una, queue)).wakes, (await pageOf(tao, queue)).wakes], [true, false]);

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  // It goes on as a clock does. An open page looks at when something was added, so the question and its answer need times of their own.
  const goes = setInterval(() => t.mock.timers.tick(1), 1);
  t.after(() => clearInterval(goes));
  const minute = async (waiting: number) => { load.waiting = waiting; t.mock.timers.tick(60_000); await lookOnce(); };
  await minute(0);
  await minute(9);
  await comes(1);
  const [news] = await woken(mine);
  assert(news?.kind === "assistant" && news.from?.title === "The queue" && news.from.id === queue);
  assert(!words(mine.screen(mine.main())).some(text => text.includes("woke you")), "what woke it is not shown as the person's own message");

  for (const waiting of [9, 0, 9, 0, 9]) await minute(waiting);
  await comes(1);
  t.mock.timers.tick(3_600_000);
  await minute(9);
  await comes(2);
  assert.equal((await woken(other)).length, 0);

  await mine.as(() => mine.assistant.letWake(queue, false));
  assert.deepEqual(mine.state.wakes.map(({ on }) => on), [false]);
  t.mock.timers.tick(3_600_000);
  await minute(0);
  await minute(9);
  await comes(2);
  load.waiting = 0;
});

test("the assistant makes a page that keeps a history, and it goes on while nobody looks", async t => {
  // Begins with a minute, so it is clear when the next one does.
  t.mock.timers.enable({ apis: ["Date"], now: Math.ceil(Date.now() / 60_000 + 60) * 60_000 });
  const page = await open(una);
  const said = await page.say("main", "Keep a history of our model servers");
  const card = said.at(-2);
  assert(card?.kind === "page", JSON.stringify(words(said)));
  const saved = await pageOf(una, card.page);
  const [fn] = saved.runs;
  assert.deepEqual([fn.schedule, saved.paused, fn.stored > 0], [{ every: "1m" }, false, true]);
  await page.refresh();
  assert.deepEqual(page.state.planned, [{ page: card.page, title: "History of the model servers", schedules: [{ every: "1m" }], paused: false }]);

  // Written down once while it was tried, and then once a minute, however often somebody looks.
  const kept = async () => { t.mock.timers.tick(5000); return stored(fn.id, "select server, count(*) as rows, count(per_second) as rates from load group by server order by server"); };
  const [first] = await kept();
  assert.deepEqual([first?.server, first?.rows], ["SGLang", 1]);
  await run(una, fn.id, { hours: 168 });
  await run(una, fn.id);
  assert.equal((await kept())[0]!.rows, 1);
  for (const passed of [0, 60_000, 0, 60_000]) { t.mock.timers.tick(passed); await runDue(); }
  assert.deepEqual((await kept()).map(({ rows }) => rows), [3, 3]);
  // After a night asleep it runs once, and not for each minute that it missed.
  t.mock.timers.tick(8 * 3_600_000);
  await Promise.all([runDue(), runDue()]);
  await runDue();
  assert.deepEqual((await kept()).map(({ rows }) => rows), [4, 4]);

  // Only its owner stops it.
  await call("PATCH", `/api/pages/${card.page}`, { cookie: una, body: { shared: { everyone: true } } });
  assert.notEqual((await call("PATCH", `/api/pages/${card.page}`, { cookie: tao, body: { paused: true } })).status, 200);
  await page.as(() => page.assistant.letRun(card.page, false));
  assert.equal(page.state.planned[0]!.paused, true);
  t.mock.timers.tick(600_000);
  await runDue();
  assert.equal((await kept())[0]!.rows, 4);
  await page.as(() => page.assistant.letRun(card.page, true));
  await runDue();
  assert.equal((await kept())[0]!.rows, 5);

  // What it keeps goes with the page.
  const file = fileOf(fn.id);
  assert(existsSync(file));
  await call("DELETE", `/api/pages/${card.page}`, { cookie: una });
  assert(!existsSync(file));
  t.mock.timers.tick(600_000);
  await runDue();
  assert(!existsSync(file), "nothing runs for a page that is gone");
});

test("a function changes its database only when all of it worked, and the next one goes on with it", async () => {
  const more = { store: "counts", schedule: { every: "1h" } };
  const count = (rest = "") => `export default async ({ db, scheduled, last }) => {
    await db.query("create table if not exists seen (at integer primary key, note text)");
    if (scheduled) await db.query("insert into seen (note) values (?)", [{ whole: 1 }]);
    ${rest}
    return { rows: await db.query("select note, 7 / ? as whole, :a as named from seen".replace(", :a as named", ""), [2]), named: await db.query("select :a as a", { a: true }) };
  }`;
  const { body: first } = await write(tao, count(), more);
  assert.deepEqual(first.answer, { rows: [{ note: '{"whole":1}', whole: 3 }], named: [{ a: 1 }] });
  const rows = () => stored(first.function, "select count(*) as rows from seen")[0]!.rows;
  assert.equal(rows(), 1);
  assert.match((await write(tao, count(`if (last) { await db.query("delete from seen"); throw new Error("too late"); }`), more)).body.error, /too late/u);
  assert.equal(rows(), 1);
  const { body: next } = await write(tao, count(), more);
  assert.equal(next.answer.rows.length, 2, "it was tried on a copy with what is there");
  assert.equal(rows(), 1);
  assert.equal(fileOf(next.function), fileOf(first.function));
  assert.notEqual(fileOf((await write(una, count(), more)).body.function), fileOf(first.function), "a name is one person's");
  assert.deepEqual((await json(call("GET", `/api/functions/${next.function}`, { cookie: tao }))).body.schedule, { every: "1h" });
  assert.match((await write(tao, count())).body.error, /no database/u);
});

test("a function reaches its own database and no other file", async () => {
  const tries = ["attach database '/tmp/other.sqlite' as other", "/* x */ -- y\n attach '/tmp/other.sqlite' as other", "vacuum into '/tmp/other.sqlite'", "pragma journal_mode = delete",
    "select 1; attach '/tmp/other.sqlite' as other", "select load_extension('/tmp/x')", "begin"];
  const { body } = await write(una, `export default async ({ db }) => {
    const answers = [];
    for (const sql of ${JSON.stringify(tries)}) answers.push(await db.query(sql).then((rows) => "ran: " + JSON.stringify(rows), (error) => "refused: " + error.message));
    return { answers, columns: await db.query("select 1 as one; -- so it is") };
  }`, { store: "tries" });
  assert(body.answer, body.error);
  for (const [index, answer] of (body.answer.answers as string[]).entries()) assert.match(answer, /^refused/u, tries[index]);
  assert.deepEqual(body.answer.columns, [{ one: 1 }]);
  assert(!existsSync("/tmp/other.sqlite"));
});

test("a schedule goes by the clock where the person is", () => {
  const due = (schedule: Schedule, last: string, now: string) => isDue(schedule, new Date(last), new Date(now));
  assert.equal(due({ every: "15m" }, "2026-12-30T09:14:59Z", "2026-12-30T09:15:00Z"), true);
  assert.equal(due({ every: "15m" }, "2026-12-30T09:15:01Z", "2026-12-30T09:29:59Z"), false);
  const nine = { at: "09:00", timeZone: "Asia/Taipei" };
  assert.equal(due(nine, "2026-12-29T02:00:00Z", "2026-12-30T00:59:59Z"), false);
  assert.equal(due(nine, "2026-12-29T02:00:00Z", "2026-12-30T01:00:00Z"), true);
  assert.equal(due(nine, "2026-12-30T01:00:03Z", "2026-12-30T15:00:00Z"), false);
  // 30 December 2026 is a Wednesday. The app was off on Monday, and catches up.
  const mondays = { ...nine, days: [1] };
  assert.equal(due(mondays, "2026-12-21T01:00:03Z", "2026-12-30T05:00:00Z"), true);
  assert.equal(due(mondays, "2026-12-28T01:00:03Z", "2026-12-30T05:00:00Z"), false);
});

test("a day in a function is the day of the person it was written for", async () => {
  const at = Date.UTC(2026, 11, 30, 4);
  const code = `export default async ({ db }) => ({
    hours: new Date(${at}).getHours(), midnight: new Date(${at}).setHours(0, 0, 0, 0), sql: await db.query("select datetime(? / 1000, 'unixepoch', 'localtime') as here", [${at}]),
  })`;
  for (const [timeZone, hours, midnight, here] of [["Asia/Taipei", 12, Date.UTC(2026, 11, 29, 16), "2026-12-30 12:00:00"], ["America/New_York", 23, Date.UTC(2026, 11, 29, 5), "2026-12-29 23:00:00"]] as const) {
    assert.deepEqual((await write(una, code, { store: "days", timeZone })).body.answer, { hours, midnight, sql: [{ here }] });
  }
});

test("a page with a schedule wakes the assistant with what that found", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 20_000_000 });
  const goes = setInterval(() => t.mock.timers.tick(1), 1);
  t.after(() => clearInterval(goes));
  const wakes = { when: "the numbers of the day are there", rule: "Every day at 9" };
  const { body } = await write(ada, "export default async ({ scheduled, last }) => ({ days: (last?.days ?? 0) + (scheduled ? 1 : 0), wake: scheduled ? { days: (last?.days ?? 0) + 1 } : null })",
    { wakes, schedule: { at: "09:00" }, timeZone: "Asia/Taipei" });
  const { id: daily } = await save(ada, "The day", `<script>\nconst { data } = useQuery("run", { function: "${body.function}" })\n</script>\n\n<Text>{data?.answer.days}</Text>`);
  const page = await open(ada);
  const comes = async (count: number) => {
    const woken = async () => { await page.refresh(); return (await page.show(page.main())).filter(entry => entry.kind === "assistant" && entry.from?.id === daily).length; };
    for (let i = 0; i < 100 && await woken() < count; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await woken(), count);
  };
  await page.as(() => page.assistant.letWake(daily, true));
  for (const day of [1, 2]) {
    t.mock.timers.tick(24 * 3_600_000);
    await runDue();
    await lookOnce();
    await lookOnce();
    await comes(day);
  }
});

test("why a run failed for its owner is not for the others who have the page", async t => {
  const { body } = await write(ada, `export default async ({ data, last }) => {
    const { events } = await data.calendar({});
    if (last?.runs === 2) throw new Error("It knows " + events.length + " dates of Ada.");
    return { runs: (last?.runs ?? 0) + 1 };
  }`, { perPerson: true, schedule: { every: "1m" } });
  const { id } = await save(ada, "Failing", `<script>\nconst { data } = useQuery("run", { function: "${body.function}" })\n</script>\n\n<Text>{data?.answer.runs}</Text>`);
  await call("PATCH", `/api/pages/${id}`, { cookie: ada, body: { shared: { everyone: true } } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
  await runDue();
  const why = async (cookie: string) => (await pageOf(cookie, id)).runs[0].planned.error as string;
  assert.match(await why(ada), /It knows \d+ dates of Ada\.$/u);
  assert.equal(await why(tao), "Only the owner of the page sees why.");
});

test("a server that is off is on the page as such, and what a removed person wrote goes with them", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000_000 });
  load.off = true;
  const { answer } = await run(ada, busy);
  load.off = false;
  assert.deepEqual(answer.servers, [{ name: "vLLM", off: true }, { name: "SGLang", off: true }]);

  const ivo = await member(ada, "Ivo");
  const { body: { function: id } } = await write(ivo.cookie, "export default async () => ({ a: 1 })");
  const page = await save(ivo.cookie, "Ivo's", `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n<Text>{data?.answer.a}</Text>`);
  await call("PATCH", `/api/pages/${page.id}`, { cookie: ivo.cookie, body: { shared: { everyone: true } } });
  assert.equal((await run(ada, id)).status, 200);
  await call("DELETE", `/api/people/${(await find(ada, ivo.email))!.id}`, { cookie: ada });
  assert.equal((await run(ada, id)).status, 404);
});
