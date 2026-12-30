import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test, { after, afterEach, before, mock } from "node:test";
import { startAgentServer, type AgentServer } from "@little-stack/harness/server";
import type { ToolSet, UIMessage } from "ai";
import { call, cookieOf, member, people, site } from "./app.ts";

const { helperChat, isHelper, taskMessage } = await import("../agents/assistant/helper-chat.ts");
const { agentFolder, localAssistant } = await import("../agents/assistant/local.ts");
const { signAppToken } = await import("../lib/app-token.ts");
const { Assistant } = await import("../lib/assistant.ts");
const { entriesOf, helperName } = await import("../lib/entries.ts");
const { assistantFolder, pageAnswer, saveTriggerAnswer } = await import("../lib/local.ts");
const { standInModel } = await import("../world/stand-in.ts");

let server: AgentServer;
let ada = "", una = "";
/** Holds back the sales helper's model, so there is time to open it and to write to it. */
let hold: { until: Promise<void>; go: () => void } | undefined;
before(async () => {
  const model = standInModel();
  const stream = model.doStream;
  model.doStream = async options => {
    const asked = JSON.stringify(options.prompt.findLast(({ role }) => role === "user")?.content);
    if (/bike by bike/u.test(asked)) {
      options.abortSignal?.throwIfAborted();
      await Promise.race([hold?.until, new Promise((_, stop) => options.abortSignal?.addEventListener("abort", () => stop(options.abortSignal!.reason)))]);
    }
    return stream(options);
  };
  server = await startAgentServer({
    agentDir: agentFolder, agentName: "assistant", dataDir: assistantFolder, port: 0, token: "a token for tests only", log: () => {},
    loadHarness: async () => await localAssistant({
      dataDir: assistantFolder, model, askPage: pageAnswer, onAnswer: saveTriggerAnswer, answers: () => ({ notes: "Office" }),
      helpers: person => ({ url: `${site}/api/agent`, token: signAppToken(person) }),
    }) as never,
  });
  Object.assign(process.env, { LOCAL_AGENT_URL: server.url, LOCAL_AGENT_TOKEN: "a token for tests only" });
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "wheels and gears" } }));
  una = (await member(ada, "Una")).cookie;
});
afterEach(() => hold?.go());
after(() => server.close());

// What the page and the assistant ask this app goes to the route: the page with its cookie, the assistant with its key.
const signedIn = new AsyncLocalStorage<string>();
/** LittleDB hears a Stop at once, and takes some seconds to end the answer. Until then the conversation changes. */
let lateStop = false;
const network = globalThis.fetch;
mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input, site);
  if (url.origin !== site) return network(input, init);
  if (lateStop && url.pathname.endsWith("/stop")) return new Response(null, { status: 204 });
  const { signal } = init;
  const response = await call(init.method ?? "GET", url.pathname + url.search, {
    cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined, signal: lateStop ? undefined : signal, headers: init.headers as Record<string, string>,
  });
  if (!lateStop) return response;
  if (init.method === "POST") return new Response(response.body?.pipeThrough(new TransformStream(), { signal: signal ?? undefined }), response);
  if (url.pathname !== "/api/agent/chats") return response;
  const list = await response.json() as { chats: object[] };
  return Response.json({ ...list, chats: list.chats.map(chat => ({ ...chat, updatedAt: new Date().toISOString() })) });
});
Object.assign(globalThis, { document: { visibilityState: "visible" } });

/** Opens the app in a browser of its own. */
async function open(cookie: string) {
  const assistant = new Assistant({ kind: "local", url: `${site}/api/agent`, feedback: false }, await (await call("GET", "/api/chats", { cookie })).json());
  const chat = (id: string) => assistant.read().opened[id]!.chat;
  const page = {
    assistant, chat,
    as: <T>(run: () => T) => signedIn.run(cookie, run),
    screen: (id: string) => page.drawn(id).filter(({ kind }) => kind !== "thought"),
    drawn: (id: string) => entriesOf(chat(id).messages, { asked: () => false, working: assistant.read().working.includes(id) }),
    helpers: () => page.screen("main").filter(entry => entry.kind === "helper"),
  };
  await page.as(() => assistant.open("main"));
  return page;
}

async function until<T>(look: () => T | undefined | false) {
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    const found = look();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Waited 10 seconds for ${look}`);
}
const holdSales = () => { hold = { until: Promise.resolve(), go: () => {} }; hold.until = new Promise(go => { hold!.go = go; }); };
const words = (screen: ReturnType<typeof entriesOf>) => screen.map(entry => "text" in entry ? entry.text : entry.kind);
const ready = "Get me ready for Monday's meeting";

test("the assistant gives the parts of a job to helpers, and puts their answers together", async () => {
  const page = await open(ada);
  await page.as(() => page.chat("main").sendMessage({ text: ready }));
  const helpers = page.helpers();
  assert.deepEqual(helpers.map(({ name }) => name), ["Sales", "Stock", "Calendar", "Team"]);
  assert(helpers.every(({ answer, now }) => answer && !now));
  assert.match(words(page.screen("main")).at(-1)!, /Sales[\s\S]*City 2: 6 in stock[\s\S]*Lea Saddle, until/u);

  // Each one is a conversation that stays. It is not among the person's own, and never news.
  await page.as(() => page.assistant.refresh());
  const { chats, helpers: listed } = page.assistant.read();
  assert.deepEqual([chats.map(({ id }) => id), listed.map(({ title }) => title).sort()], [["main"], ["Calendar", "Sales", "Stock", "Team"]]);
  const stock = helpers[1]!.chat;
  await page.as(() => page.assistant.open(stock));
  assert.deepEqual(page.screen(stock).map(({ kind }) => kind), ["task", "did", "assistant"]);
  assert.equal(helperName(page.chat("main").messages, stock), "Stock");
});

test("a person opens a helper at work and tells it something else, and the assistant goes on with that", async () => {
  holdSales();
  const page = await open(una);
  const said = page.as(() => page.chat("main").sendMessage({ text: ready }));
  const sales = await until(() => page.helpers().length === 4 && page.helpers()[0]);
  assert(sales.now && !page.drawn("main").some(entry => entry.kind === "thought" && entry.now !== undefined), "the line says that it works");
  await page.as(() => page.assistant.follow(sales.chat, sales.task, new AbortController().signal));
  await until(() => page.assistant.read().working.includes(sales.chat));
  assert.deepEqual(words(page.screen(sales.chat)), ["How did we sell in November and December, bike by bike?"]);

  await page.as(() => page.assistant.tell(sales.chat, "How did we sell this week?"));
  await said;
  assert.deepEqual(page.screen(sales.chat).map(({ kind }) => kind), ["task", "you", "did", "assistant"]);
  const { answer } = page.helpers()[0]!;
  assert.match(answer!, /From 2026-12-21 through 2026-12-24 you sold 31 bikes/u);
  assert(words(page.screen("main")).at(-1)!.includes(answer!));
  const { output } = page.chat("main").messages.at(-1)!.parts.find(part => part.type === "tool-ask_helper") as unknown as { output: { personSaid: string[] } };
  assert.deepEqual(output.personSaid, ["How did we sell this week?"], "the assistant hears what the person said there");
});

test("a helper that a person stops says so, and the others still count", async () => {
  holdSales();
  const page = await open(ada);
  const said = page.as(() => page.chat("main").sendMessage({ text: ready }));
  const sales = await until(() => page.helpers().filter(({ now }) => now).find(({ name }) => name === "Sales"));
  await page.as(() => page.assistant.follow(sales.chat, sales.task, new AbortController().signal));
  await until(() => page.assistant.read().working.includes(sales.chat));
  await page.as(() => page.assistant.halt(sales.chat));
  await said;
  assert.deepEqual(page.helpers().slice(-4).map(({ answer }) => Boolean(answer)), [false, true, true, true]);
  assert.match(words(page.screen("main")).at(-1)!, /This one was stopped/u);
});

test("an answer that a person stops stays stopped while LittleDB still ends it", async () => {
  holdSales();
  lateStop = true;
  const page = await open(una);
  const said = page.as(() => page.chat("main").sendMessage({ text: ready }));
  await until(() => page.helpers().slice(-4).filter(({ now }) => now).length === 4);
  await page.as(() => page.assistant.halt("main"));
  await said;
  const stopped = page.screen("main");
  // Something else on the page changes, such as a helper that is done.
  await page.as(() => page.assistant.refresh());
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(page.assistant.read().working, []);
  assert.deepEqual(page.screen("main"), stopped);
  lateStop = false;
  await page.as(() => page.assistant.halt("main"));
});

test("the helpers end with the assistant, also those that no page has opened", async () => {
  holdSales();
  const page = await open(ada);
  const said = page.as(() => page.chat("main").sendMessage({ text: ready }));
  const sales = await until(() => page.helpers().slice(-4).filter(({ now }) => now).find(({ name }) => name === "Sales"));
  const streams = async () => (await call("GET", `/api/agent/chats/${sales.chat}/stream`, { cookie: ada })).status === 200;
  await until(streams);
  await page.as(() => page.assistant.halt("main"));
  await said;
  await until(async () => !await streams());
});

test("a helper has no helpers, and nobody else can read what it wrote", async () => {
  const { id: person } = (await people(ada)).find(({ name }) => name === "Ada Spoke")!;
  const agent = (path: string, user: string) => call("GET", `/api/agent${path}`, { headers: { "x-little-user": user } });
  const { chats } = await (await agent("/chats", signAppToken(person))).json() as { chats: { id: string }[] };
  const helper = chats.find(({ id }) => isHelper(id))!.id;
  assert.equal((await agent(`/chats/${helper}`, signAppToken(person))).status, 200);
  assert.equal((await agent(`/chats/${helper}`, "local")).status, 401);
  assert.equal((await agent("/chats", signAppToken(person, Date.now() - 3 * 3_600_000))).status, 401, "an old key");
  const { messages } = await (await call("GET", `/api/agent/chats/${helper}`, { cookie: una })).json() as { messages: UIMessage[] };
  assert.deepEqual(messages, []);

  const { config } = await localAssistant({ dataDir: assistantFolder, model: standInModel(), answers: () => ({}), askPage: pageAnswer, onAnswer: () => {}, helpers: () => { throw new Error("A helper asked for one."); } });
  const execute = (config.tools as ToolSet).ask_helper!.execute!;
  const ask = (session: string) => execute({ name: "Stock", task: "Look." }, { toolCallId: "one", messages: [], session: { id: session }, files: {} } as never) as Promise<{ error: string }>;
  assert.match((await ask("ada.helper-one")).error, /You are a helper/u);
  assert.match((await ask("somebody")).error, /no helpers in this conversation/u);
});

test("a helper's conversation is named after the call that started it", () => {
  const chat = helperChat("main", "call_7f/3a+b=");
  assert.equal(chat, "helper-call_7f3ab");
  assert(isHelper(chat) && isHelper(`ada.${chat}`) && !isHelper("ada.topic-helper"));
  assert.equal(helperChat("main", "call_2", chat), chat, "the assistant can go on with one");
  assert.equal(helperChat("main", "call_2", "main"), "helper-call_2", "and never writes into the person's own conversations");
  assert.equal(taskMessage("call_2"), "task-call_2");
});

test("the page shows a workflow that the assistant made, and says when it ran", async () => {
  const page = await open(una);
  const { sendMessage } = page.chat("main");
  const seen = new Set<string>();
  const watch = setInterval(() => page.screen("main").forEach(entry => "now" in entry && entry.now && "text" in entry && seen.add(entry.text)), 1);
  await page.as(() => sendMessage({ text: "Make a workflow for our Monday briefing" }));
  const [made, answer] = page.screen("main").slice(-2);
  assert(made?.kind === "workflow");
  assert.deepEqual([made.name, made.title], ["monday_briefing", "Monday briefing"]);
  assert.match(made.text, /^What to know on Monday/u);
  assert(answer?.kind === "assistant");
  await page.as(() => sendMessage({ text: "Run my Monday briefing" }));
  clearInterval(watch);
  assert.deepEqual(words(page.screen("main")).slice(-3, -1), ["Run my Monday briefing", "Ran Monday briefing"]);
  const ran = page.screen("main").at(-2);
  assert.equal(ran?.kind === "did" && ran.workflow, "monday_briefing", "the label opens the workflow's page");
  assert.deepEqual([...seen], ["Making a workflow", "Running Monday briefing"]);
  const changed = (call: string, description: string) => ({ type: "tool-define_workflow", toolCallId: call, state: "output-available", input: { id: "monday_briefing", description }, output: { status: "defined", tool: "monday_briefing" } }) as const;
  const cards = entriesOf([{ id: "a", role: "assistant", parts: [changed("1", "Sales"), changed("2", "Sales and stock")] }], { asked: () => false });
  assert.deepEqual(cards.map(card => card.kind === "workflow" && card.text), ["Sales and stock"], "a workflow changed in the same answer has one card");
});
