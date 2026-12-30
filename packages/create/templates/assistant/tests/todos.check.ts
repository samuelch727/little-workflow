import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { UIMessage } from "ai";
import { call, cookieOf } from "./app.ts";
import { open, startLocalAssistant, words } from "./browser.ts";

const { entriesOf } = await import("../lib/entries.ts");

let stop = async () => {};
let ada = "";
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "wheels and gears" } }));
});
after(() => stop());

test("a longer job shows one list in the conversation, which fills up while the assistant works", async () => {
  const page = await open(ada);
  const seen = new Set<string>();
  const states = () => page.state.opened.main && page.drawn("main").flatMap(entry => entry.kind === "todos" ? entry.todos.map(({ state }) => state).join(" ") : []);
  const watch = setInterval(() => states()?.forEach(each => seen.add(each)), 1);
  const screen = await page.say("main", "Make me a page that shows what to order");
  clearInterval(watch);
  assert.deepEqual(screen.map(({ kind }) => kind), ["you", "todos", "did", "did", "page", "assistant"]);
  assert.deepEqual(states(), ["done done done done"]);
  for (const each of ["now open open open", "done now open open", "done done done now"]) assert(seen.has(each), `${each} was on the page, among ${[...seen].join(", ")}`);
  const drawn = (entries: typeof screen) => entries.map(entry => entry.kind === "todos" ? entry : [entry.kind, entry.id]);
  assert.deepEqual(drawn(await (await open(ada)).show("main")), drawn(screen), "it is there on the next device");
  assert.deepEqual(words(await page.say("main", "Who is away?")).slice(-3, -1), ["Who is away?", "Looked people up"], "a short question has none");
});

const asked = (id: string) => ({ id, role: "user", parts: [{ type: "text", text: "Go" }] });
const list = (state: string, ...todos: [text: string, status?: string][]) =>
  ({ type: "tool-write_todos", toolCallId: crypto.randomUUID(), state, input: { todos: todos.map(([text, status]) => ({ text, status })) } });
const lists = (working: boolean, ...messages: object[]) => entriesOf(messages as UIMessage[], { asked: () => false, working })
  .flatMap(entry => entry.kind === "todos" ? [entry.todos.map(({ text, state }) => `${text}: ${state}`)] : []);
const answer = (...parts: object[]) => ({ id: "a", role: "assistant", parts });

test("the first list grows while it is written, and a later one takes its place in one go", () => {
  const first = list("output-available", ["Look", "in_progress"], ["Write", "pending"]);
  assert.deepEqual(lists(true, asked("q"), answer(list("input-streaming"))), [], "no empty box");
  assert.deepEqual(lists(true, asked("q"), answer(list("input-streaming", ["Look", "in_progress"], ["Wri"]))), [["Look: now", "Wri: open"]]);
  assert.deepEqual(lists(true, asked("q"), answer(first, list("input-streaming", ["Look", "completed"]))), [["Look: now", "Write: open"]]);
  assert.deepEqual(lists(true, asked("q"), answer(first, list("input-available", ["Look", "completed"], ["Write", "in_progress"]))), [["Look: done", "Write: now"]]);
});

test("nothing in a list goes on once the assistant stops, and the next message has a list of its own", () => {
  const begun = answer(list("output-available", ["Look", "completed"], ["Write", "in_progress"]));
  assert.deepEqual(lists(false, asked("q"), begun), [["Look: done", "Write: open"]]);
  assert.deepEqual(lists(true, asked("q"), begun, asked("r")), [["Look: done", "Write: open"]]);
  assert.deepEqual(lists(true, asked("q"), begun, asked("r"), { ...answer(list("output-available", ["Write", "in_progress"])), id: "b" }), [["Look: done", "Write: open"], ["Write: now"]]);
});
