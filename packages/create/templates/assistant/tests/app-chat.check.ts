import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { call, cookieOf, member } from "./app.ts";
import { open, startLocalAssistant, until, words } from "./browser.ts";
import { depotKey, depotModel, startDepot } from "./depot.ts";

// A developer builds an app by talking to the assistant, and a colleague uses it in their own conversation.

type Page = Awaited<ReturnType<typeof open>>;
let ada: string, noa: Awaited<ReturnType<typeof member>>, page: Page, stop: () => void, depot: Awaited<ReturnType<typeof startDepot>>;
const model = depotModel();
before(async () => {
  depot = await startDepot();
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  noa = await member(ada, "Noa");
  page = await open(ada);
});
after(() => { stop(); depot.close(); });

/** Presses a button on the card that waits, once it is there. */
const press = async ({ assistant }: Page, allow: boolean) => (await until(() => Object.values(assistant.read().questions).find(({ asks }) => asks && !asks.sending))).answer({ allow });
const waiting = (page: Page, chat: string) => page.state.opened[chat] && page.screen(chat).find(entry => entry.kind === "ask" && entry.answer === "waiting") as Extract<ReturnType<Page["screen"]>[number], { kind: "ask" }> | undefined;
const ended = ({ state }: Page, chat: string) => until(() => !state.working.includes(chat));
/** Goes to the app's sign-in page and comes back from it. */
async function signsIn(cookie: string, as: string) {
  const { url } = await (await call("POST", "/api/built-apps/depot/sign-in", { cookie, body: {} })).json() as { url: string };
  const back = (await fetch(`${url}&as=${as}`, { redirect: "manual" })).headers.get("location")!;
  assert.match((await call("GET", new URL(back).pathname + new URL(back).search, { cookie })).headers.get("location")!, /\/connected\?app=depot$/u);
}

test("the assistant reads a description, and an address inside the network waits for an admin's click", async () => {
  const chat = page.main(), said = page.say(chat, `Connect ${depot.url}/docs`);
  const asks = await until(() => waiting(page, chat));
  assert.deepEqual([asks.title, asks.text, asks.answer], [`Open ${new URL(depot.url).host}`, "It is inside your network.", "waiting"]);
  assert.equal(depot.asked.length, 0, "nothing goes there before");
  await press(page, true);
  assert.deepEqual((await said).map(({ kind }) => kind), ["you", "app", "assistant"]);
  assert.deepEqual(page.state.shown, { chat, kind: "app", id: "depot" });
});

test("the person fills in the key, and neither the model nor the conversation ever has it", async () => {
  const chat = page.main();
  assert.equal((await page.say(chat, `Our sign-in page is ${depot.url}/login`)).at(-2)!.kind, "app-form");
  const { wanted } = await (await call("GET", "/api/built-apps/depot", { cookie: ada })).json() as { wanted: object };
  assert.equal((await call("PATCH", "/api/built-apps/depot", { cookie: ada, body: { signIn: wanted, secret: depotKey } })).status, 200);
  await signsIn(ada, "ada");
  await page.as(() => page.assistant.did(chat, "saved how people sign in to Depot, and signed in"));
  await ended(page, chat);
  const screen = page.screen(chat);
  assert.deepEqual(screen.slice(-7).map(entry => "text" in entry && entry.kind !== "assistant" ? [entry.kind, entry.text] : entry.kind),
    [["step", "You saved how people sign in to Depot, and signed in"], ["did", "Depot: Look up stock"], ["did", "Depot: Find orders"], "app", ["did", "Depot: Find orders"], "app-share", "assistant"]);
  const token = depot.tokens.keys().next().value!;
  for (const seen of [JSON.stringify(page.assistant.read().opened[chat]!.chat.messages), JSON.stringify(model.doStreamCalls)]) for (const secret of [depotKey, token]) assert(!seen.includes(secret));
});

test("a colleague signs in when they first need it, and sees what goes out before it changes something", async () => {
  assert.equal((await call("PATCH", "/api/built-apps/depot", { cookie: ada, body: { sharing: "all" } })).status, 200);
  const theirs = await open(noa.cookie), chat = theirs.main();
  assert.deepEqual((await theirs.say(chat, "How many Trail 5 are free?")).slice(-2).map(({ kind }) => kind), ["app-sign-in", "assistant"]);
  await signsIn(noa.cookie, "noa");
  await theirs.as(() => theirs.assistant.did(chat, "signed in to Depot"));
  await ended(theirs, chat);
  assert.equal(words(theirs.screen(chat)).at(-1), "**14** Trail 5 are free.");

  for (const allow of [false, true]) {
    const said = theirs.say(chat, "Reserve 8 Trail 5 for Mori Cycles");
    const card = await until(() => waiting(theirs, chat));
    assert.deepEqual([card.title, card.rows], ["Reserve bikes in Depot", [["Model", "Trail 5"], ["Count", "8"], ["Customer", "Mori Cycles"]]]);
    await press(theirs, allow);
    assert.equal(words(await said).at(-1), allow ? "Done. Depot keeps them under R-1." : "Fine, I reserved nothing.");
    assert.equal(depot.reservations.length, allow ? 1 : 0);
  }
  assert.deepEqual(depot.reservations, [{ model: "Trail 5", count: 8, customer: "Mori Cycles", by: "noa" }]);
});

test("who has no apps and builds none isn't told about them, and the assistant has no tools for them", async () => {
  await call("PATCH", "/api/built-apps/depot", { cookie: ada, body: { sharing: "me" } });
  const offered = async (cookie: string) => {
    const theirs = await open(cookie);
    await theirs.say(theirs.main(), "Hello");
    return model.doStreamCalls.at(-1)!.tools!.map(({ name }) => name).filter(name => /app/u.test(name));
  };
  assert.deepEqual(await offered(noa.cookie), []);
  assert.deepEqual((await offered(ada)).sort(), ["app_watch_app", "build_app", "call_app", "find_app_calls"]);
});

test("a trigger looks in an app while nobody is here, and says when its person has to sign in", async () => {
  const chat = page.main();
  await page.say(chat, "Tell me when Trail 5 drops below 20");
  const heard = (said: RegExp) => until(async () => {
    const screen = await (await open(ada)).show(chat);
    return said.test(words(screen).at(-1)!) && screen;
  });
  await heard(/Only 14 Trail 5 are left/u);
  depot.tokens.clear();
  await page.say(chat, "Tell me when Trail 5 drops below 20");
  assert.equal((await heard(/sign in to Depot again/u)).at(-2)!.kind, "app-sign-in");
});
