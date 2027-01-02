import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import type { FileUIPart } from "ai";
import { documentsIn, withDocuments } from "../lib/document-links.ts";
import { call, cookieOf } from "./app.ts";
import { open, startLocalAssistant, until, words } from "./browser.ts";

const { standInModel } = await import("../world/stand-in.ts");

/** Holds the model back in the middle of its words, or of a tool call it writes. */
let hold: { at: "text-delta" | "tool-input-delta"; until: Promise<void>; go: () => void } | undefined;
function holdAt(at: "text-delta" | "tool-input-delta") {
  const { promise: until, resolve: go } = Promise.withResolvers<void>();
  hold = { at, until, go };
}
const goOn = () => { hold?.go(); hold = undefined; };

const model = standInModel();
const stream = model.doStream;
/** What the model was asked last. */
let prompt: Awaited<Parameters<typeof stream>[0]>["prompt"] = [];
model.doStream = async options => {
  prompt = options.prompt;
  const { stream: whole, ...rest } = await stream(options);
  let seen = 0;
  return { ...rest, stream: whole.pipeThrough(new TransformStream({
    async transform(part, controller) {
      if (part.type === hold?.at && ++seen === 3) await Promise.race([hold.until, new Promise((_, stop) => options.abortSignal?.addEventListener("abort", () => stop(options.abortSignal!.reason)))]);
      controller.enqueue(part);
    },
  })) };
};

let stop = async () => {};
let ada = "";
before(async () => {
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
});
afterEach(goOn);
after(() => stop());

/** Opens the app, says something, and waits until the model is held. */
async function begun(text: string) {
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  const from = page.screen(id).length;
  const said = page.say(id, text);
  const screen = () => page.screen(id).slice(from);
  return { page, id, said, screen, tell: (words: string, files?: FileUIPart[]) => page.as(() => page.assistant.tell(id, words, files)) };
}
/** What the app kept, as another tab would show it. */
const kept = async (id: string) => {
  const other = await open(ada);
  return words(await other.show(id));
};

test("words that come while the assistant writes end its answer there, and it goes on from them", async () => {
  holdAt("text-delta");
  const { page, id, screen, tell } = await begun("How did we sell this week?");
  const half = await until(() => screen().find(({ kind }) => kind === "assistant"));
  assert(half.kind === "assistant" && half.writing);
  const told = [tell("Who is away?"), tell("And what is on the calendar?")];
  const words = screen().at(-1);
  assert(words?.kind === "you" && !words.waits && words.text === "Who is away?\n\nAnd what is on the calendar?", "both are there at once");
  await until(() => !page.state.held[id]);
  goOn();
  await Promise.all(told);
  assert.deepEqual(screen().map(({ kind }) => kind), ["you", "did", "assistant", "you", "did", "assistant"]);
  const [, , ended, sent] = screen();
  assert(ended?.kind === "assistant" && ended.text.split(" ").length < 5, "it wrote no more");
  assert.equal(sent?.id, words.id, "the words stay where they were");
  assert.deepEqual(page.state.working, []);
  await page.refresh();
  assert.deepEqual(await kept(id), page.screen(id).map(entry => "text" in entry ? entry.text : entry.kind));
});

test("what the assistant does it finishes first, and then it reads the words that waited", async () => {
  holdAt("tool-input-delta");
  const { page, id, screen, tell } = await begun("How did we sell this week?");
  await until(() => screen().some(({ kind }) => kind === "did"));
  const told = tell("Who is away?");
  await new Promise(resolve => setTimeout(resolve, 200));
  const words = screen().at(-1);
  assert(words?.kind === "you" && words.waits);
  assert(page.state.working.includes(id));
  hold!.at = "text-delta";
  hold!.go();
  await told;
  assert.deepEqual(screen().map(entry => "text" in entry && entry.kind !== "assistant" ? entry.text : entry.kind).slice(0, 2), ["How did we sell this week?", "Looked through the orders"]);
  assert.deepEqual(screen().slice(-3).map(({ kind }) => kind), ["you", "did", "assistant"]);
});

test("documents wait with the words, each of them once", async () => {
  const offer = { id: "0b9f7a3e-5d1c-4c1e-9a57-2f0f6f1f2a11", name: "Offer.docx" }, prices = { id: "7f3c2b1a-8e4d-4b6f-8a90-1c2d3e4f5a66", name: "Prices.xlsx" };
  holdAt("tool-input-delta");
  const { page, id, said, screen, tell } = await begun("How did we sell this week?");
  await until(() => screen().some(({ kind }) => kind === "did"));
  const told = Promise.all([tell(withDocuments([offer], "Make it shorter")), tell(withDocuments([offer, prices], "With the new prices"))]);
  const waiting = screen().at(-1);
  assert(waiting?.kind === "you" && waiting.waits);
  assert.deepEqual([waiting.text, waiting.documents], ["Make it shorter\n\nWith the new prices", [offer, prices]]);
  assert.deepEqual(documentsIn(page.state.held[id]!.text).documents, [offer, prices]);
  page.assistant.hurry(id);
  await until(() => !page.state.held[id]);
  goOn();
  await Promise.all([said, told]);
});

test("Send now does not wait, and Stop gives the words and the files back", async () => {
  for (const hurries of [true, false]) {
    holdAt("tool-input-delta");
    const { page, id, said, screen, tell } = await begun("How did we sell this week?");
    await until(() => screen().some(({ kind }) => kind === "did"));
    const file = await page.as(() => page.assistant.giveFile(id, new File(["Bo, 24 December"], "holidays.csv", { type: "text/csv" }), "blob:holidays"));
    const told = Promise.all([tell("", [file]), tell("Who is away?")]);
    const waiting = screen().at(-1);
    assert(waiting?.kind === "you" && waiting.waits && waiting.text === "Who is away?" && waiting.files?.[0]?.filename === "holidays.csv");
    if (hurries) {
      page.assistant.hurry(id);
      await until(() => !page.state.held[id]);
      goOn();
    } else {
      const { text, files } = page.as(() => page.assistant.stop(id))!;
      assert.deepEqual([text, files], ["Who is away?", [file]]);
    }
    await Promise.all([said, told]);
    assert.deepEqual(screen().map(({ kind }) => kind), hurries ? ["you", "you", "assistant"] : ["you"]);
    assert.deepEqual([page.state.working, page.state.held], [[], {}]);
    goOn();
  }
});

test("a person can write instead of pressing Allow, and nothing is saved then", async () => {
  const { page, screen, tell } = await begun("Add a note to order PB-3107: please deliver on 27 December");
  await until(() => Object.keys(page.state.questions).length);
  await tell("Who is away?");
  const asked = screen().find(({ kind }) => kind === "ask");
  assert(asked?.kind === "ask" && asked.answer === "declined");
  assert.deepEqual(screen().slice(-3).map(({ kind }) => kind), ["you", "did", "assistant"]);
});

test("Stop right after sending ends the answer, and what the person wrote stays in the conversation", async () => {
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  // Each time the message is a little further on its way: the page still asks whether an earlier answer goes on, or the app has it.
  const waits = [undefined, 0, 5, 50];
  for (const [at, wait] of waits.entries()) {
    holdAt("text-delta");
    const said = page.as(() => page.assistant.tell(id, `Question ${at}`));
    if (wait !== undefined) await new Promise(resolve => setTimeout(resolve, wait));
    page.as(() => page.assistant.stop(id));
    await said;
    assert.deepEqual(page.state.working, []);
    await page.refresh();
    assert(words(page.screen(id)).includes(`Question ${at}`), "it does not go away again");
  }
  const questions = waits.map((_, at) => `Question ${at}`);
  const all = async () => {
    const everything = await kept(id);
    return everything.slice(everything.indexOf(questions[0]!));
  };
  await until(async () => (await all()).includes(questions.at(-1)!));
  // Stop can reach the app a moment after the question. Until then the model stays held, so only Stop can end the answer.
  await until(async () => (await call("GET", `/api/agent/chats/${id}/stream`, { cookie: ada })).status === 204);
  goOn();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual((await all()).filter(text => text.startsWith("Question")), questions);
  assert((await all()).every(text => text.split(" ").length < 5), "nobody answers them");
});

test("an answer that the person stopped is no news to them", async () => {
  holdAt("text-delta");
  const { page, id, said, screen } = await begun("How did we sell this week?");
  await until(() => screen().some(({ kind }) => kind === "assistant"));
  page.as(() => page.assistant.stop(id));
  await said;
  await new Promise(resolve => setTimeout(resolve, 500));
  const other = await open(ada);
  await other.show(id);
  assert.equal(other.state.opened[id]!.away, undefined);
});

test("the assistant hears that the person gave a question up, and not when they write more to it", async () => {
  for (const [next, stops] of [["Who is away?", true], ["And what is on the calendar?", false]] as const) {
    holdAt("text-delta");
    const { page, id, said, screen, tell } = await begun("How did we sell this week?");
    await until(() => screen().some(({ kind }) => kind === "assistant"));
    if (stops) {
      page.as(() => page.assistant.stop(id));
      // Nobody writes the next thing in the same moment.
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const told = tell(next);
    await until(() => JSON.stringify(prompt).includes(next));
    goOn();
    await Promise.all([said, told]);
    const asked = prompt.filter(({ role }) => role === "user").at(-2)!;
    assert.equal(JSON.stringify(asked.content).includes("The user stopped your answer to this message."), stops);
  }
});

test("an earlier question whose answer comes last does not take away what is there by then", async t => {
  const network = globalThis.fetch;
  let first = false, answer = () => {};
  const late = new Promise<void>(resolve => { answer = resolve; }), held = Promise.withResolvers<void>();
  t.after(() => answer());
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await network(input, init);
    if (!first || !new URL(input instanceof Request ? input.url : input, "http://app").pathname.endsWith("/chats/main")) return response;
    first = false;
    held.resolve();
    await late;
    return response;
  });
  const [here, elsewhere] = [await open(ada), await open(ada)];
  const main = here.main();
  await here.show(main);
  await elsewhere.say(main, "First from my phone");
  first = true;
  const slow = here.refresh();
  await held.promise;
  await elsewhere.say(main, "Second from my phone");
  await here.refresh();
  const there = words(here.screen(main));
  assert(there.includes("Second from my phone"));
  answer();
  await slow;
  assert.deepEqual(words(here.screen(main)), there);
});
