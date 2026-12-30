import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { SavedPage } from "@little-ui/react/chat";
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
const { lookOnce } = await import("../lib/waking.ts");
const pagesOf = uiPages("/api/ui");

let stop = async () => {};
let ada = "", tao = "", una = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "wheels and gears" } }));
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
  await call("PATCH", `/api/pages/${dashboard}`, { cookie: ada, body: { sharing: "all" } });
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
  await call("PATCH", `/api/pages/${page}`, { cookie: una, body: { sharing: "all" } });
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
  await call("PATCH", `/api/pages/${page.id}`, { cookie: ada, body: { sharing: "all" } });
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
  await call("PATCH", `/api/pages/${queue}`, { cookie: ada, body: { sharing: "all" } });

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

test("a server that is off is on the page as such, and what a removed person wrote goes with them", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000_000 });
  load.off = true;
  const { answer } = await run(ada, busy);
  load.off = false;
  assert.deepEqual(answer.servers, [{ name: "vLLM", off: true }, { name: "SGLang", off: true }]);

  const ivo = await member(ada, "Ivo");
  const { body: { function: id } } = await write(ivo.cookie, "export default async () => ({ a: 1 })");
  const page = await save(ivo.cookie, "Ivo's", `<script>\nconst { data } = useQuery("run", { function: "${id}" })\n</script>\n\n<Text>{data?.answer.a}</Text>`);
  await call("PATCH", `/api/pages/${page.id}`, { cookie: ivo.cookie, body: { sharing: "all" } });
  assert.equal((await run(ada, id)).status, 200);
  await call("DELETE", `/api/people/${(await find(ada, ivo.email))!.id}`, { cookie: ada });
  assert.equal((await run(ada, id)).status, 404);
});
