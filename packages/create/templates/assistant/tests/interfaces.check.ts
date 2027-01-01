import assert from "node:assert/strict";
import test, { after, before, mock } from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { startAgentServer, type AgentServer } from "@little-stack/harness/server";
import type { SavedPage } from "@little-ui/react/chat";
import type { Shared, SharedForm } from "../lib/page-access.ts";
import { call, cookieOf, find, member, site } from "./app.ts";

const { agentFolder, localAssistant } = await import("../agents/assistant/local.ts");
const { Assistant } = await import("../lib/assistant.ts");
const { entriesOf } = await import("../lib/entries.ts");
const { pointedIn, withPointed, wordsIn } = await import("../lib/pointed.ts");
const { assistantFolder, pageAnswer, saveTriggerAnswer } = await import("../lib/local.ts");
const { standInModel } = await import("../world/stand-in.ts");

let server: AgentServer;
let ada = "", tao = "", una = "";
before(async () => {
  server = await startAgentServer({
    agentDir: agentFolder, agentName: "assistant", dataDir: assistantFolder, port: 0, token: "a token for tests only", log: () => {},
    loadHarness: async () => await localAssistant({
      dataDir: assistantFolder, model: standInModel(), askPage: pageAnswer, onAnswer: saveTriggerAnswer, answers: () => ({}),
    }) as never,
  });
  Object.assign(process.env, { LOCAL_AGENT_URL: server.url, LOCAL_AGENT_TOKEN: "a token for tests only" });
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: "Office" })).cookie;
  una = (await member(ada, "Una")).cookie;
});
after(() => server.close());

// Each browser is signed in as one person. What the page's own code asks this app goes to the route.
const signedIn = new AsyncLocalStorage<string>();
const network = globalThis.fetch;
mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input, site);
  if (url.origin !== site) return network(input, init);
  return call(init.method ?? "GET", url.pathname + url.search, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined, signal: init.signal });
});
Object.assign(globalThis, { document: { visibilityState: "visible" } });

/** Opens a conversation in a browser of its own. */
async function open(cookie: string, id: string) {
  const assistant = new Assistant({ kind: "local", url: `${site}/api/agent`, feedback: false }, await (await call("GET", "/api/chats", { cookie })).json());
  const as = <T>(run: () => T) => signedIn.run(cookie, run);
  await as(() => assistant.open(id));
  const { chat } = assistant.read().opened[id]!;
  const screen = () => entriesOf(chat.messages, { asked: () => false }).filter(({ kind }) => kind !== "thought");
  return { assistant, chat, as, screen, say: (text: string) => as(async () => { await chat.sendMessage({ text }); return screen(); }) };
}

/** What an interface asks this app for, as one person. */
const ask = async (cookie: string, request: object) => {
  const response = await call("POST", "/api/ui", { cookie, body: request });
  return { status: response.status, body: await response.json() as any };
};
const openPage = (cookie: string, id: string, version?: number) => call("GET", `/api/pages/${id}${version ? `?version=${version}` : ""}`, { cookie });
const read = async (cookie: string, id: string, version?: number) => await (await openPage(cookie, id, version)).json() as SavedPage & { shared: Shared; versions: { version: number }[]; owner: { me: boolean } };
const list = async (cookie: string) => signedIn.run(cookie, () => pagesOf.list());
const { uiPages } = await import("@little-ui/react/chat");
const pagesOf = uiPages("/api/ui");

const kinds = (screen: ReturnType<typeof entriesOf>) => screen.map(({ kind }) => kind);

test("a chart stands in the conversation, also when it is opened again, and the button under it keeps it", async () => {
  const laptop = await open(ada, "topic-chart");
  const screen = await laptop.say("Show me our sales as a chart");
  assert.deepEqual(kinds(screen), ["you", "view", "assistant"]);
  const view = screen[1]!;
  assert(view.kind === "view" && view.title === "Weekly sales" && !view.writing);
  assert.deepEqual(kinds((await open(ada, "topic-chart")).screen()), ["you", "view", "assistant"]);

  const source = (laptop.chat.messages.at(-1)!.parts.find(({ type }) => type === "tool-show_ui") as unknown as { input: { source: string } }).input.source;
  const saved = await laptop.as(() => laptop.assistant.pagesFrom("topic-chart").save({ title: "Our sales", source }));
  assert.deepEqual([saved.title, saved.version, saved.url], ["Our sales", 1, `/pages/${saved.id}`]);
  assert.deepEqual(laptop.assistant.read().shown, { chat: "topic-chart", kind: "page", id: `${saved.id}@1` }, "it opens beside the conversation");
});

test("the assistant makes a page, and changes it from another conversation without losing the first version", async () => {
  const made = await (await open(ada, "topic-page")).say("Make me a page of our sales, week by week");
  const card = made[1]!;
  assert(card.kind === "page" && card.title === "Weekly sales" && card.version === 1);
  assert.deepEqual(kinds(made), ["you", "page", "assistant"], "the page has its own place, so it is not drawn here too");

  const changed = await (await open(ada, "topic-later")).say('Change my page "Weekly sales": show the cities too');
  assert.deepEqual(kinds(changed), ["you", "did", "page", "assistant"]);
  const next = changed[2]!;
  assert(next.kind === "page" && next.page === card.page && next.version === 2);
  const [now, first] = [await read(ada, card.page), await read(ada, card.page, 1)];
  assert.match(now.source, /label: "City"/u);
  assert.doesNotMatch(first.source, /label: "City"/u);

  const back = await call("PATCH", `/api/pages/${card.page}`, { cookie: ada, body: { bringBack: 1 } });
  assert.equal((await back.json() as SavedPage).version, 3);
  assert.equal((await read(ada, card.page)).source, first.source);
  assert.deepEqual((await read(ada, card.page)).versions.map(({ version }) => version), [3, 2, 1]);
});

test("the person points at a part of a page or of a chart, and the assistant changes that one", async () => {
  const card = (await (await open(ada, "topic-point")).say("Make me a page of our sales, week by week"))[1]!;
  assert(card.kind === "page");
  const part = { at: `/pages/${card.page}`, title: "Weekly sales", label: "Sales by week", about: 'the chart "Sales by week".' };
  const later = await open(ada, "topic-point-later"), changed = await later.say(withPointed(part, "Show the cities too"));
  assert.deepEqual(kinds(changed), ["you", "did", "page", "assistant"]);
  assert.match((await read(ada, card.page)).source, /label: "City"/u);
  assert(changed[0]!.kind === "you");
  assert.deepEqual(pointedIn(changed[0]!.text), [{ part, words: "Show the cities too" }]);

  const chart = await open(ada, "topic-point-chart"), view = (await chart.say("Show me our sales as a chart"))[1]!;
  assert(view.kind === "view");
  const next = await chart.say(withPointed({ ...part, at: `#${view.ui}` }, "Show the cities too"));
  assert.deepEqual(kinds(next), ["you", "view", "assistant", "you", "view", "assistant"]);
});

test("what the person pointed at keeps its words, also when two messages went out as one", () => {
  const week = { at: "#ui_abc", title: 'The "best" [week]', label: "31\n+24%", about: 'the part "31\n+24%"' };
  const city = { at: "/pages/4f1c02d7-0000-4000-8000-000000000000", title: "Sales", label: "City", about: "the heading" };
  const text = `Two things.\n\n${withPointed(week, "Without refunds\n\nand in euros")}\n\n${withPointed(city, "Larger")}`;
  assert.deepEqual(pointedIn(text), [
    { words: "Two things." },
    { part: { at: "#ui_abc", title: "The best week", label: "31 +24%", about: 'the part "31 +24%"' }, words: "Without refunds\n\nand in euros" },
    { part: city, words: "Larger" },
  ]);
  assert.equal(wordsIn(text), "Two things.\n\nWithout refunds\n\nand in euros\n\nLarger");
  for (const own of ["[a link](https://example.com): words", '[x](/documents/3f9a51c0 "x"): words', ""]) assert.equal(wordsIn(own), own);
});

test("the assistant makes a 3D game and a street map, and a game can be a page", async () => {
  const game = await (await open(ada, "topic-game")).say("Make me a page with a 3D game");
  const card = game[1]!;
  assert(card.kind === "page" && card.title === "Parcel run");
  assert.match((await read(ada, card.page)).source, /^<Frame [\s\S]*from "three"[\s\S]*<\/Frame>\s*$/u);
  assert.deepEqual(kinds(await (await open(ada, "topic-map")).say("Show me our customers on a map")), ["you", "view", "assistant"]);
});

test("a game gets an empty frame that is locked away from the app", async () => {
  const { GET } = await import("../app/frame/route.ts");
  const response = GET();
  assert.match(response.headers.get("content-type")!, /^text\/html/u);
  assert.equal(response.headers.get("connection-allowlist"), "()", "it can't reach anything");
  assert.equal(response.headers.get("document-isolation-policy"), "isolate-and-credentialless", "it can't hold up the app");
});

test("a page is its maker's until they share it, and only they can change it", async () => {
  const { id, source } = (await signedIn.run(ada, () => pagesOf.save({ title: "Stock", source: "Hello" })));
  const others = async () => Promise.all([tao, una].map(async cookie => (await openPage(cookie, id)).status));
  const share = (shared: Partial<SharedForm>, cookie = ada) => call("PATCH", `/api/pages/${id}`, { cookie, body: { shared } });
  assert.deepEqual(await others(), [404, 404]);
  assert(!(await list(tao)).some(page => page.id === id));
  await share({ teams: ["Office"] });
  assert.deepEqual(await others(), [200, 404], "Tao is in the Office too");
  const { id: unasId } = (await find(ada, "una@company.example"))!;
  await share({ teams: ["Office", "Nobody's team"], people: [unasId, unasId, "nobody"] });
  assert.deepEqual(await others(), [200, 200]);
  assert.deepEqual((await read(ada, id)).shared, { everyone: false, teams: ["Office"], people: [{ id: unasId, name: "Una" }] });
  assert.deepEqual((await read(una, id)).shared, { everyone: false, teams: [], people: [] }, "she isn't told who else has it");
  assert.equal((await openPage((await member(ada, "Bo", { team: "Office" })).cookie, id)).status, 200, "whoever joins the team has it too");
  await share({ people: [unasId] });
  assert.deepEqual(await others(), [404, 200], "the new list takes the place of the one before");
  await share({ everyone: true });
  assert.deepEqual(await others(), [200, 200]);
  assert((await list(una)).some(page => page.id === id));

  const theirs = await read(una, id, 1);
  assert.deepEqual([theirs.owner.me, theirs.versions], [false, []]);
  for (const response of [await share({}, una), await call("PATCH", `/api/pages/${id}`, { cookie: una, body: { bringBack: 1 } }), await call("DELETE", `/api/pages/${id}`, { cookie: una })]) assert.equal(response.status, 403);
  await assert.rejects(signedIn.run(una, () => pagesOf.save({ id, title: "Mine now", source })), /Only Ada Spoke can change this page/u);

  assert.equal((await call("DELETE", `/api/pages/${id}`, { cookie: ada })).status, 204);
  assert.deepEqual([(await openPage(ada, id)).status, ...await others()], [404, 404, 404]);
});

test("an interface reads the data as the person who looks at it, and can only read", async () => {
  const query = (cookie: string, source: string, query: object = {}) => ask(cookie, { type: "query", source, query });
  const dates = async (cookie: string) => (await query(cookie, "calendar")).body;
  assert.notDeepEqual(await dates(tao), await dates(una), "each team has its own dates");
  const { body } = await query(una, "people", {});
  assert.match(JSON.stringify(body), /"until"/u);
  assert.doesNotMatch(JSON.stringify(body), /reason|leave|sick/iu, "why somebody is away is not for a page");
  assert((await query(ada, "orders", { from: "tomorrow" })).status >= 400);
  assert.equal((await call("POST", "/api/ui", { body: { type: "query", source: "orders", query: {} } })).status, 401);

  await assert.rejects(signedIn.run(ada, () => pagesOf.save({ title: "Orders", source: "<script>\nconst save = useAction(\"add_order_note\")\n</script>\n\n<Button onClick={() => save()}>Go</Button>" })));
});

test("the pages of a person who is removed go with them", async () => {
  const ivo = await member(ada, "Ivo");
  const { id } = await signedIn.run(ivo.cookie, () => pagesOf.save({ title: "Ivo's", source: "Hello" }));
  await call("PATCH", `/api/pages/${id}`, { cookie: ivo.cookie, body: { shared: { everyone: true } } });
  assert.equal((await openPage(ada, id)).status, 200);
  await call("DELETE", `/api/people/${(await find(ada, ivo.email))!.id}`, { cookie: ada });
  assert.equal((await openPage(ada, id)).status, 404);
});
