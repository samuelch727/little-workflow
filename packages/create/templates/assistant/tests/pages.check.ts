import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import test, { after, before } from "node:test";
import type { UIMessage } from "ai";
import { call, connect, cookieOf, lastMail, member, site } from "./app.ts";
import { open, signedIn, startLocalAssistant, until, words } from "./browser.ts";

const { chatsWith, cutOff, isClosed, isNew } = await import("../lib/assistant.ts");
const { db } = await import("../lib/db.ts");
const { entriesOf } = await import("../lib/entries.ts");
const { memoryPage } = await import("../lib/memory.ts");
const { personFrom } = await import("../lib/people.ts");
const { own } = await import("../lib/places.ts");
const { allowed } = await import("../lib/schema.ts");

let stop = async () => {};
let ada = "", tao = "", una = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao")).cookie;
  una = (await member(ada, "Una")).cookie;
});
after(() => stop());

test("each person has their own conversation, and it is there on their next device", async () => {
  const [laptop, other] = [await open(una), await open(tao)];
  const said = words(await laptop.say("main", "Who is away?"));
  assert.deepEqual(said.slice(0, 2), ["Who is away?", "Looked people up"]);
  assert.match(said[2]!, /Lea Saddle, until/u);
  assert.deepEqual(await other.show("main"), []);
  await until(() => laptop.state.seen.main);
  assert.deepEqual(words(await (await open(una)).show("main")), said);
});

test("what the model thinks is one line above the answer, also on the next device", async () => {
  const page = await open(ada);
  await page.say("main", "How did we sell this week?");
  const drawn = page.drawn("main");
  assert.deepEqual(drawn.map(({ kind }) => kind), ["you", "thought", "did", "assistant"]);
  const [, thought] = drawn;
  assert(thought?.kind === "thought" && thought.now === undefined);
  assert.match(thought.text, /^They want numbers[\s\S]*\n\nThat is all I need\./u, "what it thought before and after it looked");
  const next = await open(ada);
  await next.show("main");
  assert.deepEqual(next.drawn("main").map(({ id, kind }) => [id, kind]), drawn.map(({ id, kind }) => [id, kind]));
});

test("a thought is the same line from before its first word until the answer begins", () => {
  const thinks = (text: string, state = "streaming") => ({ type: "reasoning", text, state });
  const tool = (state: string, output?: object) => ({ type: "tool-find_orders", toolCallId: "c1", state, input: {}, output });
  const drawn = (...parts: object[]) => entriesOf([
    { id: "q", role: "user", parts: [{ type: "text", text: "How did we sell?" }] },
    ...parts.length ? [{ id: "a", role: "assistant", parts }] : [],
  ] as UIMessage[], { asked: () => false, working: true }).slice(1).map(entry => [entry.kind, entry.id, "now" in entry ? entry.now : undefined, "text" in entry ? entry.text : ""]);
  const line = "q-thought-0";
  assert.deepEqual(drawn(), [["thought", line, "", ""]]);
  assert.deepEqual(drawn(thinks("")), [["thought", line, "", ""]], "a provider can begin with nothing");
  assert.deepEqual(drawn(thinks("The orders")), [["thought", line, "The orders", "The orders"]]);
  const looked = [thinks("The orders have it.", "done"), tool("output-available", { orders: [] })];
  const did = drawn(...looked).find(([kind]) => kind === "did")!;
  assert.deepEqual(drawn(...looked), [["thought", line, "", "The orders have it."], did], "it thinks about what it found");
  assert.deepEqual(drawn(...looked, thinks("Now I")), [["thought", line, "Now I", "The orders have it.\n\nNow I"], did]);
  assert.deepEqual(drawn(...looked, thinks("Now I know.", "done"), { type: "text", text: "31", state: "streaming" }).map(([kind, id, now]) => [kind, id, now]),
    [["thought", line, undefined], ["did", did[1], did[2]], ["assistant", "a-3", undefined]]);
});

test("an app that the person is not signed in to is a card in the conversation, and a group gets none", async () => {
  const used = (state: string, working = false) => entriesOf([{ id: "a", role: "assistant", parts: [{ type: "tool-mcp_call_tool", toolCallId: "c1", state, input: { server: "hr-app", tool: "days_left" }, output: {} }] }] as unknown as UIMessage[], { asked: () => false, working }).flatMap(entry => entry.kind === "did" ? entry.text : []);
  assert.deepEqual([used("input-available", true), used("output-available"), used("input-available")], [["Using Hr app"], ["Used Hr app"], []]);
  const output = { type: "little.mcp.connect", server: "calendar", title: "Calendar", host: "calendar.example", ref: "add_1" };
  const drawn = (output: object) => entriesOf([{ id: "a", role: "assistant", parts: [{ type: "tool-connect_calendar", toolCallId: "c1", state: "output-available", input: {}, output }] }] as UIMessage[], { asked: () => false });
  assert.deepEqual(drawn(output), [{ id: "a-0", kind: "connect", app: "add_1", title: "Calendar" }]);
  assert.deepEqual(drawn({ ...output, ref: undefined }), [], "one that this app can't sign in to");
  const ends = (output: object) => cutOff([{ id: "q", role: "user", parts: [] }, { id: "a", role: "assistant", parts: [{ type: "tool-connect_calendar", toolCallId: "c1", state: "output-available", input: {}, output }] }] as never);
  assert.deepEqual([ends(output), ends({})], [false, true], "the answer is not cut off, it waits for the person");
  const { groupGate } = await import("../agents/assistant/group.ts");
  const gate = (name: string, input: object = {}) => (groupGate as (call: { name: string; input: object }) => { action: string })({ name, input }).action;
  assert.deepEqual(["connect_calendar", "set_trigger", "find_orders"].map(name => gate(name)), ["stub", "stub", "run"]);
  assert.deepEqual(["connect_calendar", "list_events"].map(tool => gate("mcp_call_tool", { server: "calendar", tool })), ["stub", "run"]);
});

test("each assistant has one conversation, and one from before can only be read", async () => {
  const page = await open(una);
  assert(isClosed(page.state, "chat-spring"));
  await page.say("chat-spring", "What is on the calendar?");
  await until(() => chatsWith(page.state, own).some(({ id, title }) => id === "chat-spring" && title === "What is on the calendar?"));
  assert.equal((await open(una)).main(), "main", "a message elsewhere changes nothing");
  assert(!words(await page.show("main")).includes("What is on the calendar?"));
  assert.equal((await call("GET", "/api/agent/chats/somebody-else.main", { cookie: una })).status, 404, "another person's conversation has no address here");
});

test("nothing is written before Allow, and then the app writes it for the signed-in person", async () => {
  const page = await open(una);
  const written = () => db().select({ tool: allowed.tool, what: allowed.what, person: allowed.person }).from(allowed).all();
  const asked = () => page.state.opened.main && page.screen("main").findLast(entry => entry.kind === "ask");
  const ask = async (answer: (question: { tool: string; input: object }) => Promise<object>) => {
    const said = page.say("main", "Add a note to order PB-3107: please deliver on 27 December");
    const question = await until(() => { const last = asked(); return last && last.answer === "waiting" && last; });
    assert.deepEqual([question.title, question.text], ["Add a note to order PB-3107", "please deliver on 27 December"]);
    page.state.questions[question.call]!.answer(await answer(question));
    return [words(await said).at(-1), asked()!.answer];
  };
  assert.deepEqual(await ask(async () => ({ saved: false })), ["I left the order as it was.", "declined"]);
  assert.deepEqual(written(), []);
  const allow = (body: object) => call("POST", "/api/allow", { cookie: una, body });
  assert.deepEqual(await ask(async ({ tool, input }) => (await allow({ tool, input: { ...input, person: "somebody" }, person: "somebody" })).json()),
    ["The note is on PB-3107.", "allowed"]);
  const me = (await personFrom(new Headers({ cookie: una })))!;
  assert.deepEqual(written(), [{ tool: "add_order_note", what: { order: "PB-3107", note: "please deliver on 27 December" }, person: me.id }]);
  const refused = [{ tool: "add_order_note", input: { order: "PB-9999", note: "x" } }, { tool: "add_order_note", input: { order: "PB-3107" } }, { tool: "find_orders", input: {} }, { tool: "constructor", input: {} }];
  assert.deepEqual(await Promise.all(refused.map(async body => (await allow(body)).status)), [404, 400, 404, 404]);
  assert.equal(written().length, 1);
});

test("what the assistant writes on its own is marked as new until the person looks, on every device", async () => {
  const [laptop, phone] = [await open(tao), await open(tao)];
  await laptop.say("main", "Remind me in 1 second to call Velo Parts");
  laptop.assistant.look();
  const isUnread = (page: typeof laptop) => page.state.chats.some(chat => isNew(page.state, chat));
  await until(async () => { await laptop.refresh(); return laptop.screen("main").some(({ kind }) => kind === "away"); });
  assert(isUnread(laptop));
  const screen = laptop.screen("main");
  assert.deepEqual(words(screen).slice(-2), ["away", "You asked me to remind you to call Velo Parts."]);
  const last = screen.at(-1)!;
  assert(last.kind === "assistant" && last.from?.title === "Reminder: call Velo Parts", "it says which watch wrote it, also when the watch is gone");
  assert.equal(screen.filter(({ kind }) => kind === "you").length, 1, "the watch's own instruction is not shown as the person's words");

  await phone.show("main");
  await phone.refresh();
  assert(!isUnread(phone));
  await laptop.refresh();
  assert(!isUnread(laptop), "read on the phone");
});

test("a person sees, pauses and removes what is watched for them, and nobody else does", async () => {
  const [page, other] = [await open(tao), await open(una)];
  await page.say("main", "Tell me when any bike drops below 5 in stock");
  const watch = () => page.state.watches.find(({ description }) => description === "Any bike below 5 in stock");
  await until(watch);
  const { id, chatId, status } = watch()!;
  assert.deepEqual([chatId, status], ["main", "armed"]);
  await other.refresh();
  assert.deepEqual(other.state.watches, []);
  assert.equal((await call("POST", `/api/agent/triggers/${id}/pause`, { cookie: una })).status, 404);

  await page.as(() => page.assistant.changeWatch(id, "pause"));
  assert.equal(watch()!.status, "paused");
  await page.as(() => page.assistant.changeWatch(id, "resume"));
  assert.equal(watch()!.status, "armed");
  await page.as(() => page.assistant.changeWatch(id, "remove"));
  assert.equal(watch(), undefined);
});

const memory = async (cookie: string, team?: string) => (await memoryPage((await personFrom(new Headers({ cookie })))!, team))!;
const lines = ({ notes }: { notes: { line: string }[] }) => notes.map(({ line }) => line);
const forget = async (cookie: string, owner: object, note: string) => (await call("DELETE", "/api/memory", { cookie, body: { owner, note } })).status;

test("everyone sees their own memory, their team's and the company's", async () => {
  const eva = (await member(ada, "Eva", { team: "Field" })).cookie;
  const pages = { una: await open(una), eva: await open(eva), ada: await open(ada) };
  await pages.una.say("main", "Remember that I open the workshop at 7");
  assert.deepEqual(words(pages.una.screen("main")).at(-2), "Remembered: I open the workshop at 7");
  await pages.una.say("main", "Remember for my team that the lathe needs oil on Fridays");
  await pages.eva.say("main", "Remember for my team that the north dealers want mornings");
  // The local agent saves a note right after its answer.
  await until(async () => lines((await memory(ada, "Field")).team).length);

  const [hers, his, evas, admins] = [await memory(una), await memory(tao), await memory(eva, "Workshop"), await memory(ada, "Workshop")];
  assert.deepEqual([lines(hers.yours), lines(hers.team)], [["I open the workshop at 7"], ["The lathe needs oil on Fridays"]]);
  assert.deepEqual([lines(his.yours), lines(his.team)], [[], ["The lathe needs oil on Fridays"]]);
  assert.deepEqual([evas.shown, evas.choices, lines(evas.team)], ["Field", ["Field"], ["The north dealers want mornings"]], "asking for another team's notes changes nothing");
  assert.deepEqual([admins.shown, admins.choices, lines(admins.team), lines(admins.yours)], ["Workshop", ["Field", "Office", "Workshop"], ["The lathe needs oil on Fridays"], []]);
  assert.deepEqual([hers.teams, admins.teams!.map(({ team, notes }) => [team, notes])], [undefined, [["Office", "Office"], ["Workshop", "Workshop"], ["Field", "Field"]]]);
  assert.match(lines(his.company)[0]!, /amounts in euros/u);
  assert.deepEqual([his.company.forget, admins.company.forget, his.team.forget], [false, true, true]);
});

test("a note is forgotten for everyone who reads it, by a person who may", async () => {
  const { yours, team, company } = await memory(una);
  const [own, shared] = [yours.notes[0]!.id, team.notes[0]!.id];
  assert.equal(await forget(tao, yours.owner, own), 403, "another person's own note");
  assert.equal(await forget(ada, yours.owner, own), 403, "an admin too");
  assert.equal(await forget(una, { kind: "team", id: "Field" }, shared), 403, "another team's");
  assert.equal(await forget(una, company.owner, company.notes[0]!.id), 403);
  assert.equal(await forget(ada, company.owner, company.notes[0]!.id), 409, "a file of the project");
  assert.equal(await forget(una, yours.owner, "../../../app.sqlite"), 404);

  assert.equal(await forget(una, yours.owner, own), 200);
  assert.equal(await forget(tao, team.owner, shared), 200);
  assert.deepEqual([lines((await memory(una)).yours), lines((await memory(una)).team)], [[], []]);
  const page = await open(una);
  for (const chat of ["main", "chat-after"]) assert.equal(words(await page.say(chat, "What do you remember about me?")).at(-1), "Nothing yet. Tell me something to remember.", chat);
});

test("another team memory starts a new conversation for everyone in the team, and the old ones can be read", async () => {
  const [before, elsewhere] = [await open(una), await open(ada), await open(tao)];
  await before.say("chat-lathe", "Who is away?");
  await before.say("main", "Remember for my team that the keys are at the desk");
  await elsewhere.say("main", "Remember for my team that dealers get an answer within a day");
  await until(async () => lines((await memory(ada)).team).length);
  assert.equal((await call("PATCH", "/api/team-notes", { cookie: una, body: { team: "Workshop", notes: "Office" } })).status, 403);
  assert.equal((await call("PATCH", "/api/team-notes", { cookie: ada, body: { team: "Workshop", notes: "Nobody's" } })).status, 404);
  assert.equal((await call("PATCH", "/api/team-notes", { cookie: ada, body: { team: "Workshop", notes: "Office" } })).status, 200);

  // A page that was open all along does not know it yet, and hears it from its next message.
  await before.say("main", "Who is away?");
  assert(isClosed(before.state, "main"));
  const next = await until(() => before.main() !== "main" && before.main());

  const page = await open(una);
  assert.deepEqual([page.main(), isClosed(page.state, "main"), isClosed(page.state, "chat-lathe"), isClosed(page.state, next)], [next, true, true, false]);
  assert.deepEqual(await page.show(next), []);
  assert((await page.show("main")).length > 0, "the one before can still be read");
  assert.equal(page.main(), next, "and the next message goes to one that takes it");
  assert.equal(words(await page.say(next, "What do you remember about my team?")).at(-1), "I remember:\n\n- Dealers get an answer within a day");
  assert.notEqual((await open(tao)).main(), "main");
  assert.equal((await open(ada)).main(), "main", "the Office reads what it read before");
  assert.deepEqual((await memory(ada, "Workshop")).choices, ["Field", "Office", "Workshop"], "a memory that nobody reads now can still be found");
});

test("a page opened in the middle of an answer shows the rest of it, and the answer counts as read", async t => {
  connect(t);
  const looked = { type: "tool-staff_directory", toolCallId: "look", state: "output-available", input: {}, output: {} };
  const messages: object[] = [
    { id: "q", role: "user", parts: [{ type: "text", text: "Who is away?" }] },
    { id: "a", role: "assistant", parts: [{ type: "step-start" }, looked, { type: "step-start" }] },
  ];
  let rest: ReadableStreamDefaultController<string> | undefined;
  let running = true, slow = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/chats/chat-late")) return Response.json({ messages });
    if (url.pathname.endsWith("/chats/chat-late/stream")) {
      return running ? new Response(new ReadableStream<string>({ start: controller => { rest = controller; } }).pipeThrough(new TextEncoderStream())) : new Response(null, { status: 204 });
    }
    if (slow) return new Promise<Response>(() => {});
    return Response.json({ chats: [{ id: "chat-late", title: "Who is away?", turns: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], cursor: null });
  });
  const page = await open(tao, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  assert.deepEqual(words(await page.show("chat-late")), ["Who is away?", "Looked people up"]);
  assert.deepEqual(page.state.working, ["chat-late"], "it says at once that the assistant goes on");

  await until(() => rest);
  slow = true;
  for (const chunk of [{ type: "start", messageId: "a" }, { type: "start-step" }, { type: "tool-input-available", toolCallId: "look", toolName: "staff_directory", input: {}, providerExecuted: true },
    { type: "tool-output-available", toolCallId: "look", output: {}, providerExecuted: true }, { type: "finish-step" }, { type: "start-step" },
    { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Only Lea." }, { type: "text-end", id: "t" }, { type: "finish-step" }, { type: "finish" }]) rest!.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
  rest!.close();
  await until(() => !page.state.working.length);
  assert.deepEqual(words(page.screen("chat-late")), ["Who is away?", "Looked people up", "Only Lea."]);
  // The person can close the page now. LittleDB's list has not said yet that there is one more answer.
  await until(async () => (await (await call("GET", "/api/chats", { cookie: tao })).json()).seen["chat-late"] === 1);

  running = slow = false;
  const later = await open(tao, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  await later.show("chat-late");
  await until(() => !later.state.working.length);
  assert(cutOff(later.state.opened["chat-late"]!.chat.messages), "LittleDB has no more of it, so the page offers to ask again");
});

test("a message sent while the page still loads is answered, and nothing calls it cut off", async t => {
  connect(t);
  const asked: string[] = [];
  let nothingGoesOn: () => void = () => {}, reply: ReadableStreamDefaultController<string> | undefined;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/chats")) return Response.json({ chats: [], cursor: null });
    if (url.pathname.endsWith("/stream")) {
      asked.push("does an answer go on?");
      return new Promise<Response>(resolve => { nothingGoesOn = () => resolve(new Response(null, { status: 204 })); });
    }
    if (!url.pathname.endsWith("/chat")) return new Response(null, { status: 404 });
    asked.push("the message");
    return new Response(new ReadableStream<string>({ start: controller => { reply = controller; } }).pipeThrough(new TextEncoderStream()));
  });
  const page = await open(una, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  await page.show("chat-early");
  await until(() => asked.length);
  const said = page.say("chat-early", "Who is away?");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(asked, ["does an answer go on?"], "LittleDB would take the new answer for the earlier one");
  assert.deepEqual(page.state.working, ["chat-early"], "it says at once that the assistant works on it");
  nothingGoesOn();
  await until(() => reply);
  assert.deepEqual(asked, ["does an answer go on?", "the message"]);
  assert.deepEqual(page.state.working, ["chat-early"]);
  for (const chunk of [{ type: "start", messageId: "a" }, { type: "start-step" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Only Lea." }, { type: "text-end", id: "t" }, { type: "finish-step" }, { type: "finish" }]) reply!.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
  reply!.close();
  assert.deepEqual(words(await said), ["Who is away?", "Only Lea."]);
  assert.deepEqual(page.state.working, []);
});

test("after an answer that failed, the person can go on at once", async t => {
  connect(t);
  let changed = 0, looks = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/stream")) return ++looks === 1 ? new Response(null, { status: 204 }) : new Promise<Response>(() => {});
    if (url.pathname.endsWith("/chats/chat-failed")) return changed ? Response.json({ messages: [{ id: "q", role: "user", parts: [{ type: "text", text: "Who is away?" }] }] }) : new Response(null, { status: 404 });
    if (url.pathname.endsWith("/chat")) { changed = Date.now(); return new Response(`data: ${JSON.stringify({ type: "error", errorText: "It broke." })}\n\n`); }
    return Response.json({ chats: changed ? [{ id: "chat-failed", title: "Who is away?", turns: 0, createdAt: new Date(changed).toISOString(), updatedAt: new Date(changed++).toISOString() }] : [], cursor: null });
  });
  const page = await open(una, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  await page.say("chat-failed", "Who is away?");
  assert.equal(page.state.opened["chat-failed"]!.chat.status, "error");
  await until(async () => { await page.refresh(); return looks > 1; });
  assert.deepEqual(page.state.working, [], "LittleDB has not said yet whether that answer goes on");
});

test("the first conversation opens beside the list, and misses nothing that was written in between", async t => {
  connect(t);
  const written = [{ id: "one", role: "assistant", parts: [{ type: "text", text: "One." }] }];
  let started = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/stream")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/chats/chat-both")) {
      const answer = Response.json({ messages: written });
      if (written.length === 1) written.push({ id: "two", role: "assistant", parts: [{ type: "text", text: "Two." }] });
      started = true;
      return answer;
    }
    if (!started) return Response.json({ chats: [], cursor: null });
    return Response.json({ chats: [{ id: "chat-both", title: "One", turns: written.length, createdAt: "2026-12-27T09:00:00.000Z", updatedAt: "2026-12-27T09:00:01.000Z" }], cursor: null });
  });
  const page = await open(tao, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  assert.deepEqual(words(await page.show("chat-both")).at(-1), "One.");
  await page.refresh();
  assert.deepEqual(words(page.screen("chat-both")).slice(-1), ["Two."]);
});

test("what woke the assistant is there, also when that began while the page loaded the conversation", async t => {
  connect(t);
  const messages: object[] = [{ id: "one", role: "assistant", parts: [{ type: "text", text: "One." }] }];
  const day = "2026-12-27T09:00";
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/chats/chat-woken")) return Response.json({ messages });
    if (url.pathname.endsWith("/stream")) {
      if (messages.length > 1) return new Response(null, { status: 204 });
      // The page has the conversation, and only now the assistant is woken.
      messages.push({ id: "why", role: "user", parts: [], metadata: { littledb: { startedBy: { kind: "trigger", id: "velo", at: `${day}:02.000Z` } } } },
        { id: "two", role: "assistant", parts: [{ type: "text", text: "Two." }] });
      return new Response([{ type: "start", messageId: "two" }, { type: "start-step" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Two." }, { type: "text-end", id: "t" },
        { type: "finish-step" }, { type: "finish" }].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""));
    }
    const turns = messages.length > 1 ? 2 : 1;
    return Response.json({ chats: [{ id: "chat-woken", title: "One", turns, createdAt: `${day}:00.000Z`, updatedAt: `${day}:0${turns}.000Z` }], cursor: null });
  });
  const page = await open(tao, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  await page.show("chat-woken");
  const last = await until(() => page.screen("chat-woken").find(entry => entry.kind === "assistant" && entry.text === "Two." && entry.from));
  assert(last.kind === "assistant" && last.from?.id === "velo");
  assert.deepEqual(words(page.screen("chat-woken")), ["away", "One.", "Two."]);
});

test("an answer is cut off unless it ends with words", () => {
  const ends = (...parts: object[]) => cutOff([{ id: "q", role: "user", parts: [] }, { id: "a", role: "assistant", parts }] as never);
  const looked = { type: "tool-staff_directory", toolCallId: "look", state: "output-available", input: {}, output: {} };
  assert.deepEqual([ends(), ends(looked), ends(looked, { type: "step-start" }), ends({ type: "text", text: "On", state: "streaming" })], [true, true, true, true]);
  assert.deepEqual([ends({ type: "text", text: "Only Lea." }), ends(looked, { type: "text", text: "Only Lea.", state: "done" }, { type: "source-url", sourceId: "1", url: site })], [false, false]);
  const woken = { id: "w", role: "user", parts: [], metadata: { littledb: { startedBy: { kind: "trigger", id: "velo" } } } };
  assert(!cutOff([woken] as never), "nobody asked, so nobody asks again");
});

test("a new team or role counts from the person's next message", async t => {
  connect(t);
  const { cookie, id } = await member(ada, "Ivo");
  const teams: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, site);
    if (url.origin === site) return call(init.method ?? "GET", url.pathname, { cookie: signedIn.getStore(), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/triggers")) return Response.json({ enabled: true, triggers: [], nextCursor: null });
    if (url.pathname.endsWith("/chats")) return Response.json({ chats: [], cursor: null });
    if (!url.pathname.endsWith("/chat")) return new Response(null, { status: url.pathname.endsWith("/stream") ? 204 : 404 });
    const { keys } = JSON.parse(Buffer.from(new Headers(init.headers).get("x-little-user")!.split(".")[1]!, "base64url").toString()) as { keys: { team: string } };
    teams.push(keys.team);
    return new Response("data: [DONE]\n\n");
  });
  const page = await open(cookie, { kind: "deployed", url: "https://agents.example/c/lc_test", feedback: false });
  await page.say("main", "Who is away?");
  assert.equal((await call("PATCH", `/api/people/${id}`, { cookie: ada, body: { team: "Field" } })).status, 200);
  await page.say("main", "Who is away?");
  assert.deepEqual(teams, ["Office", "Field"], "the Workshop reads the Office's notes since the test above");
});

test("a deployed assistant's notes come from LittleDB, with the name of the person who asks", async t => {
  connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_test" });
  const me = (await personFrom(new Headers({ cookie: una })))!;
  const asked: string[] = [];
  const file = (id: string, line: string, origin: object) => ({ id, path: `${id}.md`, summary: line, content: `---\ndescription: ${line}\n---\n\nMore about it.`, updatedAt: "2026-12-24T09:00:00.000Z", origin });
  const answers: Record<string, object> = {
    "GET /v1/memory/layers": { layers: [
      { id: "l_me", name: "Personal", personal: true, keys: ["person"], across: ["team"], state: "live" }, { id: "l_team", name: "Team", personal: false, keys: ["team"], across: [], state: "live" },
      { id: "l_all", name: "Company", personal: false, keys: [], across: ["team"], state: "live" }] },
    "GET /v1/memory/layers/l_team": { layer: { id: "l_team", name: "Team", personal: false, keys: ["team"], state: "live" } },
    "GET /v1/memory/spaces/l_team": { copies: ["Field"].map(team => ({ groups: { company: "main", team }, user: null, files: 1, lastWriteAt: "2026-12-24T09:00:00.000Z" })) },
    "GET /v1/memory/people/notes": { layers: [{ layer: { id: "l_me", name: "Personal" }, agent: { id: "a", slug: "assistant" }, groups: { company: "main" }, notes: [file("own", "Short answers", { kind: "agent", by: null, traceId: "trace-1" })] }] },
    "GET /v1/memory/spaces/l_team/files": { groups: { company: "main", team: "Office" }, files: [file("by-me", "Mine", { kind: "agent", by: { id: `u:${me.id}`, label: "Una" } }), file("by-tao", "Tao's", { kind: "agent", by: { id: "u:tao", label: "Tao" } })] },
    "GET /v1/memory/spaces/l_all/files": { groups: { company: "main" }, files: [file("checked", "Checked", { kind: "tidy", by: null, note: "A later chat says 10:00." })] },
    "DELETE /v1/memory/files/own": { ok: true },
    "POST /v1/feedback": { traceId: "trace-1", scores: [] },
  };
  let told: unknown;
  let allowed = true, who = me;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    asked.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/v1/feedback") told = JSON.parse(String(init.body));
    else assert.equal(new Headers(init.headers).get("x-littledb-by"), who.id);
    if (!allowed) return Response.json({ error: { code: "forbidden", message: "This key cannot open memory." } }, { status: 403 });
    return Response.json(answers[`${init.method ?? "GET"} ${url.pathname}`]!);
  });

  const { yours, team, company, choices } = (await memoryPage(me))!;
  assert.deepEqual(yours.notes.map(({ line, text, by }) => [line, text, by]), [["Short answers", "More about it.", undefined]]);
  assert.deepEqual(team.notes.map(({ by, corrected }) => [by, corrected]), [["You", false], ["Tao", false]]);
  assert.deepEqual(company.notes.map(({ corrected, why, by }) => [corrected, why, by]), [[true, "A later chat says 10:00.", undefined]]);
  assert.deepEqual(choices, ["Office"], "a member does not hear about other teams' notes");
  assert(asked.some(each => each.startsWith("GET /v1/memory/people/notes") && each.includes(`user=${me.id}`)));
  assert(asked.filter(each => /notes|files/u.test(each)).every(each => new URLSearchParams(each.split("?")[1]).get("groups") === JSON.stringify({ company: "main", team: "Office" })), "every call names the groups");
  assert(!asked.includes("GET /v1/memory/spaces/l_team"), "nor does the app ask for them");
  who = (await personFrom(new Headers({ cookie: ada })))!;
  assert.deepEqual((await memoryPage(who))!.choices, ["Field", "Office"], "an admin can pick another team");
  assert.equal(asked.filter(each => each === "GET /v1/memory/layers").length, 1, "the next page does not wait for the layers again");
  who = me;
  assert.equal(await forget(una, yours.owner, "by-tao"), 404, "a note that is not in these notes");
  assert.equal(await forget(una, yours.owner, "own"), 200);
  assert.deepEqual(asked.slice(-2), [`DELETE /v1/memory/files/own?user=${me.id}`, "POST /v1/feedback"]);
  const { id, ...what } = told as { id: string };
  assert.deepEqual(what, { action: "Deleted a saved memory", traceId: "trace-1", userId: `u:${me.id}`, metadata: { memoryId: "own", memoryOf: "person" } }, "never what the memory said");

  allowed = false;
  assert.equal(await memoryPage(me), null, "a key without the Memory permission");
});

test("thumbs and an undo go to LittleDB for a reply in the person's own conversation, and for nothing else", async t => {
  assert.equal((await call("POST", "/api/feedback", { cookie: una, body: {} })).status, 404, "not connected");
  connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_test" });
  const me = (await personFrom(new Headers({ cookie: una })))!;
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host === "agents.example") {
      const token = JSON.parse(Buffer.from(request.headers.get("x-little-user")!.split(".")[1]!, "base64url").toString()) as { sub: string };
      assert.equal(token.sub, me.id);
      return Response.json({ messages: [{ id: "hers", role: "assistant", parts: [], metadata: { littledb: { traceId: "trace-1" } } }] });
    }
    sent.push([url.pathname, await request.json()]);
    return Response.json({ traceId: "trace-1", scores: [], revision: 1 });
  });
  const rate = (messageId: string) => call("POST", "/api/feedback", { cookie: una, body: { messageId, sessionId: "main", thumbs: "up" } });
  assert((await rate("somebody-elses")).status >= 400);
  assert.deepEqual(sent, []);
  const answer = await rate("hers");
  assert(answer.ok, await answer.text());
  assert.match(JSON.stringify(sent), /trace-1/u);
  assert((await call("POST", "/api/feedback", { cookie: una, body: { messageId: "hers", sessionId: "main", action: "Undid a saved memory" } })).ok);
  const [[, thumb], [, { id, ...what }]] = sent as any[];
  assert.deepEqual(what, { action: "Undid a saved memory", traceId: "trace-1", userId: `u:${me.id}` });
  assert.notEqual(id, thumb.id, "it does not take the place of the thumb");
});

test("a person gets one email when the assistant wrote on its own, and only LittleDB can ask for it", async t => {
  const secret = "a secret for tests only";
  const me = (await personFrom(new Headers({ cookie: una })))!;
  const { POST } = await import("../app/api/assistant-acted/route.ts");
  const key = hkdfSync("sha384", secret, "", "littledb/user-token/turn-callback/v1", 48);
  const turn = (change: object = {}) => {
    const body = JSON.stringify({
      id: "turn-1", chatId: "main", user: me.id, status: "completed", reply: "You asked me to remind you to call Velo Parts.",
      startedBy: { kind: "trigger", id: "velo" }, version: { agent: "assistant", branch: "main", id: "dep_1", number: 1 }, ...change,
    });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = `sha384=${createHmac("sha384", Buffer.from(key)).update(`${at}.${body}`).digest("hex")}`;
    return POST(new Request(`${site}/api/assistant-acted`, { method: "POST", body, headers: { "x-littledb-timestamp": at, "x-littledb-signature": signature } }));
  };
  assert.equal((await turn()).status, 401, "not connected");
  connect(t, { LITTLEDB_USER_SECRET: secret });
  assert.equal((await turn()).status, 204);
  assert.equal(lastMail(), `\nEmail to ${me.email}\nPebble wrote to you\nYou asked me to remind you to call Velo Parts.\n\n${site}/c/main\n`);

  const mails = t.mock.method(console, "log", () => { throw new Error("The mail service is away."); }).mock;
  for (const change of [{}, { id: "turn-2", user: "somebody" }, { id: "turn-3", status: "failed", reply: undefined }, { id: "turn-4", reply: " " }]) {
    assert.equal((await turn(change)).status, 204);
  }
  assert.equal(mails.callCount(), 0, "the same turn again, nobody here, and nothing to say");
  assert.equal((await turn({ id: "turn-5" })).status, 500, "LittleDB tries again");
  mails.mockImplementation(() => {});
  assert.equal((await turn({ id: "turn-5" })).status, 204);
  assert.equal(mails.callCount(), 2);
});
