import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { toolContent } from "@little-stack/littledb/agents/client";
import type { Sight } from "../components/looking/look.ts";
import { call, cookieOf, member, people } from "./app.ts";
import { open, startLocalAssistant, until } from "./browser.ts";

const { jobsIn } = await import("../agents/assistant/helper-chat.ts");
const { changesPage } = await import("../lib/assistant.ts");
const { agentOf } = await import("../lib/littledb.ts");
const { findPage } = await import("../lib/pages.ts");
const { activePerson } = await import("../lib/people.ts");
const { withPointed } = await import("../lib/pointed.ts");
const { pageDoes, withoutPage } = await import("../lib/helper-work.ts");
const { keepAnswer, keepReport } = await import("../lib/reports.ts");
const { standInModel } = await import("../world/stand-in.ts");

// A helper makes and changes what stays, and the person goes on talking meanwhile.

/** Holds back a helper that was told to wait, once it has opened the page. */
let hold = Promise.withResolvers<void>();
const model = standInModel(), stream = model.doStream;
model.doStream = async options => {
  const asked = JSON.stringify(options.prompt.findLast(({ role }) => role === "user")), last = options.prompt.at(-1)!;
  if (/You are a helper[\s\S]*Wait with it/u.test(asked) && last.role === "tool" && JSON.stringify(last).includes("open_page")) await hold.promise;
  return stream(options);
};

let ada = "", stop = async () => {};
before(async () => {
  stop = await startLocalAssistant(model, { helpers: true });
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
});
afterEach(() => { hold.resolve(); hold = Promise.withResolvers(); });
after(() => stop());

type Page = { id: string; title: string; version: number; source: string };
const pageOf = async (id: string) => await (await call("GET", `/api/pages/${id}`, { cookie: ada })).json() as Page;
const pointAt = ({ id, title }: Page, words: string) => withPointed({ at: `/pages/${id}`, title, label: "Sales by week", about: 'the chart "Sales by week".' }, words);
/** Opens the app, with a page of sales that was made just now. */
async function start(look?: Parameters<typeof open>[2]) {
  const page = await open(ada, undefined, look), id = page.main();
  await page.say(id, "Make me a page of our sales, week by week");
  const { page: made } = page.screen(id).findLast(each => each.kind === "page")!;
  return { ...page, id, state: page.assistant.read, sales: await pageOf(made), helpers: () => page.screen(id).filter(each => each.kind === "helper") };
}
const said = (screen: { kind: string; text?: string }[]) => screen.findLast(({ kind }) => kind === "assistant")?.text;

test("a change that the person points at goes to a helper, and they go on talking meanwhile", async () => {
  const { id, sales, say, screen, state, helpers } = await start();
  await say(id, pointAt(sales, "Show the cities too. Wait with it."));
  assert.equal(said(screen(id)), "A helper is on it. I'll tell you when it's done.");
  assert(!state().working.includes(id), "the assistant is free");
  assert(changesPage(state(), id, sales.id), "the page shows that something changes in it");

  await say(id, "How many City 2 do we have?");
  assert.match(said(screen(id))!, /City 2: 6 in stock/u);
  assert.equal((await pageOf(sales.id)).version, 1);
  assert(helpers().at(-1)!.now);

  hold.resolve();
  await until(() => state().shown?.byHelper);
  assert.deepEqual(state().shown, { chat: id, kind: "page", id: `${sales.id}@2`, byHelper: true }, "the new version stands beside the conversation");
  await until(() => !helpers().at(-1)!.now && !state().working.length);
  assert(!changesPage(state(), id, sales.id));
  const [card, answer] = screen(id).slice(-2);
  assert(card?.kind === "page" && answer?.kind === "assistant");
  assert.deepEqual([card.page, card.title, card.version], [sales.id, "Weekly sales", 2]);
  assert.equal(answer.text, "It shows the cities too now, with their share of the total.");
});

test("two changes to the same page take turns, and neither is lost", async () => {
  const { id, sales, say, state, helpers, screen } = await start();
  await say(id, pointAt(sales, "Show the cities too. Wait with it."));
  const first = helpers().at(-1)!;
  await until(() => state().opened[first.chat]?.chat.messages.some(({ parts }) => parts.some(part => part.type === "tool-open_page" && part.state === "output-available")));
  await say(id, pointAt(sales, "And the cities, please."));
  const second = helpers().at(-1)!;
  assert.notEqual(first.chat, second.chat);
  await new Promise(resolve => setTimeout(resolve, 800));
  const opened = () => state().opened[second.chat]?.chat.messages.flatMap(({ parts }) => parts).find(part => part.type === "tool-open_page") as { state: string; output?: { version: number } } | undefined;
  assert.equal(opened()?.state, "input-available", "it waits for the first one");
  hold.resolve();
  await until(() => helpers().slice(-2).every(({ now }) => !now) && !state().working.length);
  assert.equal(opened()!.output!.version, 2, "it begins with what the first one made");
  assert.equal((await pageOf(sales.id)).version, 2);
  assert.match(said(screen(id))!, /I can only add the cities/u);
});

test("a helper doesn't write over what somebody changed since it opened the page", async () => {
  const { id, sales, say, state, helpers } = await start();
  await say(id, pointAt(sales, "Show the cities too. Wait with it."));
  const { chat } = helpers().at(-1)!;
  const outputs = () => JSON.stringify(state().opened[chat]?.chat.messages ?? []);
  await until(() => outputs().includes('"version":1'));
  await call("PATCH", `/api/pages/${sales.id}`, { cookie: ada, body: { bringBack: 1 } });
  hold.resolve();
  await until(() => !helpers().at(-1)!.now);
  assert.match(outputs(), /This page is at version 2, and you have not seen that one\. Open it again/u);
  assert.equal((await pageOf(sales.id)).version, 2);
});

test("the app does it when the person has closed the page", async () => {
  const { sales } = await start(), chat = "topic-sales";
  const person = activePerson((await people(ada))[0]!.id)!, agent = agentOf(person);
  for await (const _ of await agent.transport().sendMessages({ trigger: "submit-message", chatId: chat, messageId: undefined, abortSignal: undefined, messages: [{ id: "cities", role: "user", parts: [{ type: "text", text: pointAt(sales, "Show the cities too.") }] }] }));
  const [job] = jobsIn(chat, await agent.history(chat));
  keepReport(person, chat, job!.id, undefined, 0);
  await until(async () => (await agent.history(chat)).at(-1)!.role === "assistant" && !jobsIn(chat, await agent.history(chat)).length);
  assert.equal((await pageOf(sales.id)).version, 2);
  assert.match(JSON.stringify((await agent.history(chat)).at(-1)), /It shows the cities too now/u);
});

test("a helper does nothing more for a person who was blocked meanwhile", async () => {
  const tao = await member(ada, "Tao"), his = await open(tao.cookie), chat = "topic-blocked";
  await his.say(his.main(), "Make me a page of our sales, week by week");
  const { page } = his.screen(his.main()).findLast(each => each.kind === "page")!;
  const person = activePerson(tao.id)!, agent = agentOf(person), made = findPage(person, page)!;
  for await (const _ of await agent.transport().sendMessages({ trigger: "submit-message", chatId: chat, messageId: undefined, abortSignal: undefined, messages: [{ id: "blocked", role: "user", parts: [{ type: "text", text: pointAt(made, "Show the cities too. Wait with it.") }] }] }));
  const [job] = jobsIn(chat, await agent.history(chat)), { helpersAtWork, pagesInHand } = globalThis as unknown as Record<"helpersAtWork" | "pagesInHand", Map<string, unknown>>;
  keepReport(person, chat, job!.id, undefined, 0);
  await until(() => pagesInHand.has(page));
  assert.equal((await call("PATCH", `/api/people/${tao.id}`, { cookie: ada, body: { blocked: true } })).status, 200);
  hold.resolve();
  await until(() => !helpersAtWork.size);
  assert.equal(findPage(person, page)!.version, 1);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(jobsIn(chat, await agent.history(chat)).length, 1, "nobody brings him the results");
});

test("the app does it when the person leaves before the assistant has asked a helper", async () => {
  const { sales } = await start(), chat = "topic-left";
  const person = activePerson((await people(ada))[0]!.id)!, agent = agentOf(person);
  const answer = await agent.transport().sendMessages({ trigger: "submit-message", chatId: chat, messageId: undefined, abortSignal: undefined, messages: [{ id: "cities-left", role: "user", parts: [{ type: "text", text: pointAt(sales, "Show the cities too.") }] }] });
  const kept = keepAnswer(person, chat, "cities-left", undefined, 0);
  for await (const _ of answer);
  await kept;
  await until(async () => (await agent.history(chat)).at(-1)!.role === "assistant" && !jobsIn(chat, await agent.history(chat)).length);
  assert.equal((await pageOf(sales.id)).version, 2);
});

test("a helper that the person asks for a document makes it once, and sees it as they do", async () => {
  const drawn: string[] = [];
  const { id, sales, say, state, helpers, assistant, as, screen } = await start({ look: async (sight: Sight) => { drawn.push(sight.name); return toolContent([{ type: "text", text: "Page 1" }]); } });
  await say(id, pointAt(sales, "Show the cities too."));
  await until(() => !helpers().at(-1)!.now && !state().working.length);
  const { chat } = helpers().at(-1)!, before = (await (await call("GET", "/api/documents", { cookie: ada })).json() as object[]).length;
  await as(() => assistant.tell(chat, "Write an offer for Mori Cycles"));
  assert.deepEqual(screen(chat).slice(-3).map(({ kind }) => kind), ["document", "did", "assistant"]);
  assert(drawn.length === 1 && /^"Offer for Mori Cycles\.docx", version \d+$/u.test(drawn[0]!), "the page makes the pictures");
  assert.equal((await (await call("GET", "/api/documents", { cookie: ada })).json() as object[]).length, before + 1);
  assert.equal(state().shown?.kind, "document");
});

test("a helper makes a page that saves what people enter, and looks into its database", async () => {
  const { id, sales, say, state, helpers, assistant, as, screen } = await start();
  await say(id, pointAt(sales, "Show the cities too."));
  await until(() => !helpers().at(-1)!.now && !state().working.length);
  const { chat } = helpers().at(-1)!;
  await as(() => assistant.tell(chat, "Make a page where we write down repairs"));
  const card = screen(chat).findLast(({ kind }) => kind === "page");
  assert(card?.kind === "page" && card.page !== sales.id, JSON.stringify(screen(chat).slice(-4)));
  const repairs = await pageOf(card.page);
  assert.match(repairs.source, /actions\.save/u);

  // The app asks the database for it too. Only the person's own conversation can change one, because they have to allow it.
  const told = async (words: string) => { await as(() => assistant.tell(chat, words)); return said(screen(chat)); };
  assert.equal(await told("How many repairs do we have?"), "0 of 0 are open.");
  assert.match((await told("Mark all repairs as done"))!, /Helpers can't do this/u);
  assert(!Object.keys(state().questions).length);

  // And it opens the page again to change it, which needs the same allowed actions in its chat.
  await say(id, pointAt(repairs, "And the cities, please."));
  await until(() => !helpers().at(-1)!.now && !state().working.length);
  const opened = state().opened[helpers().at(-1)!.chat]!.chat.messages.flatMap(({ parts }) => parts).find(part => part.type === "tool-open_page") as { state: string; output?: object };
  assert.deepEqual([opened.state, (opened.output as { version?: number }).version], ["output-available", 1], JSON.stringify(opened));
});

test("what only an open page can do waits for a page that says it does it, and not without one", async () => {
  const person = activePerson((await people(ada))[0]!.id)!;
  assert.match((await withoutPage(person, "nobody", 20)).error, /closed the app/u);
  pageDoes(person, "a page");
  const waits = await Promise.race([withoutPage(person, "a page", 20), new Promise(resolve => setTimeout(resolve, 300, "still waits"))]);
  assert.equal(waits, "still waits");
});
