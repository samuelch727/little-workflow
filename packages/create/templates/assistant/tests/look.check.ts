import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { after, before } from "node:test";
import { toolContent } from "@little-stack/littledb/agents/client";
import type { Part, Sight } from "../components/looking/look.ts";
import { numbersIn } from "../components/looking/pages.ts";
import { difference } from "../components/trying/told.ts";
import type { Thing, Way } from "../components/trying/try.ts";
import { call, cookieOf, member } from "./app.ts";
import { open, signedIn, startLocalAssistant } from "./browser.ts";

const { standInModel } = await import("../world/stand-in.ts");

// The harness shows pictures to models that can see them, and it knows those by their provider.
const model = Object.assign(standInModel(), { provider: "anthropic.messages" }), stream = model.doStream;
/** What the model was asked last, and what it asks for when somebody says "Look at …" or "Try …". */
let prompt: Awaited<Parameters<typeof stream>[0]>["prompt"] = [];
model.doStream = async options => {
  prompt = options.prompt;
  const said = prompt.at(-1)!, asked = said.role === "user" && /(Look at|Try) (\S+)/u.exec(said.content.map(part => part.type === "text" ? part.text : "").join(""));
  if (!asked) return stream(options);
  const [, does, at] = asked, [toolName, input] = does === "Try" ? ["try_page", { at, steps: [{ press: "Euros" }, { look: true }] }] : ["look", { at, phone: true }];
  const call = { type: "tool-call" as const, toolCallId: `${toolName}-${at}`, toolName, input: JSON.stringify(input) };
  const none = { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 };
  const parts = [{ type: "stream-start" as const, warnings: [] }, call, { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: { inputTokens: none, outputTokens: { total: 1, text: 1, reasoning: 0 } } }];
  return { stream: new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) };
};

let ada = "", stop = async () => {};
before(async () => {
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
});
after(() => stop());

const picture = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Draws nothing, as there is no browser here, and remembers what it had to draw. */
function painter() {
  const drawn: (Sight & Part)[] = [];
  return { drawn, look: async (sight: Sight, part: Part) => { drawn.push({ ...sight, ...part }); return toolContent([{ type: "text", text: "Page 1:" }, { type: "file", mediaType: "image/png", data: picture }]); } };
}
/** What the model got back from its last tool. */
const answer = () => { const last = prompt.at(-1)!; assert(last.role === "tool"); const part = last.content[0]!; assert(part.type === "tool-result"); return part.output; };

test("the assistant sees the document that it made", async () => {
  const { drawn, look } = painter(), page = await open(ada, undefined, { look });
  const screen = await page.say(page.main(), "Write an offer for Mori Cycles");
  assert.deepEqual(screen.map(({ kind }) => kind), ["you", "document", "did", "assistant"]);
  const [seen] = drawn;
  assert(seen?.kind === "word" && drawn.length === 1);
  assert.match(seen.name, /^"Offer for Mori Cycles\.docx", version \d+$/u);
  assert.equal(new TextDecoder().decode(seen.file.slice(0, 2)), "PK", "it gets the file itself");
  const output = answer();
  assert(output.type === "content");
  assert.equal(output.value.length, 2);
  assert.match(JSON.stringify(output.value[1]), new RegExp(`"data":"${Buffer.from(picture).toString("base64")}","mediaType":"image/png"`, "u"));
});

test("it sees what it drew, a page, and nothing that this person can't open", async () => {
  const { drawn, look } = painter(), page = await open(ada, undefined, { look }), id = page.main();
  await page.say(id, "Show me our sales as a chart");
  const { output } = page.state.opened[id]!.chat.messages.at(-1)!.parts.find(({ type }) => type === "tool-show_ui") as unknown as { output: { uiId: string } };
  await page.say(id, `Look at ${output.uiId}`);
  await page.say(id, "Make me a page of our sales, week by week");
  const card = page.screen(id).findLast(({ kind }) => kind === "page")!;
  assert(card.kind === "page");
  await page.say(id, `Look at /pages/${card.page}`);
  assert.deepEqual(drawn.map(({ kind, name, phone }) => [kind, name, phone]), [["interface", "What you drew", true], ["interface", 'The page "Weekly sales"', true]]);
  assert(drawn.every(sight => sight.kind === "interface" && /Chart/u.test(sight.source)));

  const { document } = await (await call("POST", "/api/documents/new", { cookie: ada, body: { name: "Only Ada's", markdown: "# Mine" } })).json() as { document: { id: string } };
  const { cookie } = await member(ada, "Lea"), hers = painter(), other = await open(cookie, undefined, { look: hers.look });
  await other.say(other.main(), `Look at ${document.id}`);
  assert.match(JSON.stringify(answer()), /There is no document, file, page or interface .* that this person can open/u);
  assert.equal(hers.drawn.length, 0);
});

test("it sees photos that somebody put into a page", async () => {
  const { uiPages } = await import("@little-ui/react/chat"), { id: page } = await signedIn.run(ada, () => uiPages("/api/ui").save({ title: "Repairs", source: "Hello" }));
  const put = async (name: string, data: BlobPart) => (await (await call("PUT", `/api/files/file_${randomBytes(16).toString("hex")}?${new URLSearchParams({ page, name })}`, { cookie: ada, file: new Blob([data]) })).json() as { id: string }).id;
  const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const ids = [await put("wheel.png", photo), await put("box.png", photo), await put("list.csv", "a,b")];
  const { drawn, look } = painter(), chat = await open(ada, undefined, { look }), say = (at: string) => chat.say(chat.main(), `Look at ${at}`);
  await say(ids[0]!);
  await say(`${ids[0]},${ids[1]}`);
  assert.deepEqual(drawn.map(sight => sight.kind === "pictures" ? sight.pictures.map(({ name }) => name) : [sight.kind, sight.name]), [["picture", '"wheel.png"'], [`"wheel.png", ${ids[0]}`, `"box.png", ${ids[1]}`]]);
  await say(ids[2]!);
  assert.match(JSON.stringify(answer()), /has nothing to look at\. read_document may have its words/u);

  const { cookie } = await member(ada, "Ivo"), hers = painter(), other = await open(cookie, undefined, { look: hers.look });
  await other.say(other.main(), `Look at ${ids[0]}`);
  assert.match(JSON.stringify(answer()), /is not here any more, or the page doesn't show it to you/u);
  assert.equal(hers.drawn.length, 0);
});

test("it uses a page that this person can open, and nobody else's", async () => {
  const tried: (Thing & Way)[] = [], tryOut = async (thing: Thing, way: Way) => { tried.push({ ...thing, ...way }); return toolContent([{ type: "text", text: "Nothing changed in the page." }]); };
  const page = await open(ada, undefined, { tryOut }), id = page.main();
  await page.say(id, "Make me a page of our sales, week by week");
  const card = page.screen(id).findLast(({ kind }) => kind === "page")!;
  assert(card.kind === "page");
  await page.say(id, `Try /pages/${card.page}`);
  assert.deepEqual(tried.map(({ name, steps }) => [name, steps]), [['The page "Weekly sales"', [{ press: "Euros" }, { look: true }]]]);
  assert.match(JSON.stringify(answer()), /Nothing changed in the page/u);

  const { cookie } = await member(ada, "Tom"), other = await open(cookie, undefined, { tryOut });
  await other.say(other.main(), `Try /pages/${card.page}`);
  assert.match(JSON.stringify(answer()), /There is no page or interface .* that this person can open/u);
  assert.equal(tried.length, 1);
});

test("it hears what changed in the page, and nothing else", () => {
  assert.deepEqual(difference(["Name | Hours", "Mia | 4", "Ben | 7", "Total 11"], ["Name | Hours", "Mia | 4", "Total 4"]), ["- Ben | 7", "- Total 11", "+ Total 4"]);
  assert.deepEqual(difference(["Remove", "Remove"], ["Remove"]), ["- Remove"]);
  assert.deepEqual(difference(["Mia", "Ben"], ["Ben", "Mia"]), ["The same things are there in another order."]);
  assert.equal(difference(["Mia"], ["Mia"]), undefined);
});

test("it asks for pages by their number", () => {
  assert.deepEqual([numbersIn(undefined, 9), numbersIn(undefined, 2), numbersIn("3", 9), numbersIn("1-2, 5, 2", 9), numbersIn("8-20", 9)], [[1, 2, 3, 4], [1, 2], [3], [1, 2, 5], [8, 9]]);
  for (const wrong of ["0", "10", "4-2", "all"]) assert.throws(() => numbersIn(wrong, 9), /It has 9/u);
});
