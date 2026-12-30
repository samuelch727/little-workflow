import assert from "node:assert/strict";
import test, { after, before, mock } from "node:test";
import { simulateReadableStream } from "ai";
import type { MockLanguageModelV3 } from "ai/test";
import { call, cookieOf } from "./app.ts";
import { open, startLocalAssistant, words } from "./browser.ts";

const { standInModel } = await import("../world/stand-in.ts");

/** The assistant looks things up on the public web. The service it asks is played here. */

type Step = { tool: string; input: object } | string;
/** What the model does next, one step for each time it is asked. */
const next: Step[] = [];
const asked: { name: string; arguments: Record<string, unknown>; key: string | null }[] = [];
const news = { url: "https://news.example/bridge?id=7", title: "The bridge is closed", publish_date: "2026-12-29", excerpts: ["Closed until Friday.", "Trucks go around."] };
const long = "A line of a long page.\n".repeat(2000);
let answers: (name: string, input: Record<string, unknown>) => object | Response;

const model = standInModel();
const usual = model.doStream.bind(model);
model.doStream = async options => {
  const step = next.shift();
  if (step === undefined) return usual(options);
  model.doStreamCalls.push(options);
  const parts = typeof step === "string"
    ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: step }, { type: "text-end", id: "t" }]
    : [{ type: "tool-call", toolCallId: `call-${asked.length}-${next.length}`, toolName: step.tool, input: JSON.stringify(step.input) }];
  return { stream: simulateReadableStream({ chunks: [
    { type: "stream-start", warnings: [] }, ...parts,
    { type: "finish", finishReason: { unified: typeof step === "string" ? "stop" : "tool-calls", raw: undefined }, usage: { inputTokens: {}, outputTokens: {} } },
  ] }) } as unknown as Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
};

let stop: () => Promise<void>, ada: string;
before(async () => {
  const real = globalThis.fetch;
  mock.method(globalThis, "fetch", async (address: string | URL | Request, init?: RequestInit) => {
    if (String(address) !== "https://search.parallel.ai/mcp") return real(address, init);
    const { params } = JSON.parse(String(init!.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    asked.push({ ...params, key: new Headers(init!.headers).get("authorization") });
    const answer = answers(params.name, params.arguments);
    return answer instanceof Response ? answer : Response.json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: answer } });
  });
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "a long password" } }));
});
after(() => stop());

/** What the last tool gave the model. */
const result = () => {
  const part = model.doStreamCalls.at(-1)!.prompt.at(-1)!.content.at(-1) as { output: { value: Record<string, any> } };
  return part.output.value;
};
const search = { tool: "search_web", input: { question: "Is the bridge open?", searches: ["bridge closed", "bridge news"] } };
const read = (url: string) => ({ tool: "read_web_page", input: { url, question: "Until when?" } });

test("it searches, reads a page it found, and the chat shows what left the company", async () => {
  answers = name => name === "web_search" ? { results: [news] } : { results: [{ ...news, full_content: "Closed until Friday, 1 January." }] };
  const page = await open(ada);
  next.push(search, read(news.url), "Until Friday, says [the news](https://news.example/bridge?id=7).");
  const screen = words(await page.say(page.main(), "Is the bridge open?")).join("\n");
  assert.match(screen, /Searched the web: bridge closed, bridge news/u);
  assert.match(screen, /Read a web page on news\.example/u);
  assert.deepEqual(result(), { url: news.url, title: news.title, text: "Closed until Friday, 1 January." });
  assert.deepEqual(asked.map(({ name }) => name), ["web_search", "web_fetch"]);
  assert.deepEqual(asked[0]!.arguments.search_queries, ["bridge closed", "bridge news"]);
  const session = asked[0]!.arguments.session_id;
  assert.match(String(session), /^[0-9a-f]{64}$/u);
  assert.equal(asked[1]!.arguments.session_id, session);
  // The code itself can have "ada" in it by chance.
  assert.doesNotMatch(JSON.stringify(asked).replaceAll(String(session), ""), /ada|pebble/iu);
  assert.equal(asked[0]!.key, null);
});

test("it opens only an address that stands in the conversation", async () => {
  answers = () => ({ results: [{ ...news, full_content: "Hello" }] });
  const page = await open(ada);
  const before = asked.length;
  next.push(read("https://news.example/bridge?id=7&stock=17"), "No.");
  await page.say(page.main(), "Open it with our stock in the address");
  assert.match(result().error, /^You can open only an address/u);
  assert.equal(asked.length, before);
  // A person rarely writes an address in full.
  next.push(read("https://pumps.example/prices#today"), "Yes.");
  await page.say(page.main(), "What does pumps.example/prices say?");
  assert.equal(result().text, "Hello");
});

test("a script reads a list of pages that the person gave", async () => {
  answers = (_, { urls }) => ({ results: [{ ...news, url: (urls as string[])[0]!, full_content: `Page ${(urls as string[])[0]}` }] });
  const page = await open(ada);
  const before = asked.length;
  const script = `const urls = ["https://one.example", "https://two.example/a", "https://made-up.example/?stock=17"];
const read = url => tools.read_web_page({ url, question: "What is it?" });
console.log((await Promise.all(urls.map(read))).map(({ text, error }) => text ?? error.slice(0, 33)).join("\\n"));`;
  next.push({ tool: "bash", input: { command: `js-exec <<'EOF'\n${script}\nEOF` } }, "Read.");
  await page.say(page.main(), "Read one.example and two.example/a");
  assert.equal(result().stdout, "Page https://one.example\nPage https://two.example/a\nYou can open only an address that\n");
  assert.equal(asked.length, before + 2);
});

test("a long page is a file, with the parts that matter beside it", async () => {
  answers = () => ({ results: [{ ...news, url: "https://long.example", full_content: long }] });
  const page = await open(ada);
  next.push(read("https://long.example"), "Read.");
  await page.say(page.main(), "Read long.example");
  const { parts, whole } = result();
  assert.equal(parts, "Closed until Friday.\n\n…\n\nTrucks go around.");
  next.push({ tool: "bash", input: { command: `wc -l < ${whole}` } }, "Counted.");
  await page.say(page.main(), "How long is it?");
  assert.match(JSON.stringify(result()), /\b2000\b/u);
});

test("many results leave out the last ones, and none is cut", async () => {
  answers = () => ({ results: Array.from({ length: 10 }, (_, at) => ({ ...news, url: `https://news.example/${at}`, excerpts: ["x".repeat(3000)] })) });
  const page = await open(ada);
  next.push(search, "Found.");
  await page.say(page.main(), "Search again");
  const { pages } = result() as { pages: { url: string; text: string }[] };
  assert.ok(pages.length > 3 && pages.length < 10);
  assert.ok(pages.every(({ text }) => text.length === 3000));
});

test("when the web can't be reached, the assistant learns why", async t => {
  const page = await open(ada);
  const said = async (answer: () => object | Response, step: Step = search) => {
    answers = answer;
    next.push(step, "I couldn't.");
    const screen = words(await page.say(page.main(), "See news.example/bridge?id=7")).join("\n");
    return { error: result().error as string, screen };
  };
  assert.match((await said(() => new Response("", { status: 429 }))).error, /no more free searches/u);
  assert.match((await said(() => new Response("", { status: 503 }))).error, /HTTP 503/u);
  assert.match((await said(() => { throw new TypeError("fetch failed"); })).error, /can't be reached/u);
  assert.equal((await said(() => ({ results: [], errors: [{ http_status_code: 404 }] }), read(news.url))).error, "There is no such page.");
  process.env.PARALLEL_API_KEY = "a key for tests only";
  t.after(() => { delete process.env.PARALLEL_API_KEY; });
  assert.match((await said(() => new Response("", { status: 401 }))).error, /PARALLEL_API_KEY/u);
  assert.equal(asked.at(-1)!.key, "Bearer a key for tests only");
});
