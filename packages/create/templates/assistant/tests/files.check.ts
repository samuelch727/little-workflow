import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { LittleAgentError } from "@little-stack/littledb/agents/client";
import type { FileUIPart } from "ai";
import { call, cookieOf, member } from "./app.ts";
import { open, startLocalAssistant, words } from "./browser.ts";

const { kindOf, mediaTypeOf, whyNot } = await import("../lib/files.ts");
const { standInModel } = await import("../world/stand-in.ts");

/** People give the assistant files, in the app's own page and with the assistant on this computer. */

const model = standInModel();
let stop: () => Promise<void>, ada: string;
before(async () => {
  stop = await startLocalAssistant(model);
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "a long password" } }));
});
after(() => stop());

const picture = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "bent-fork.png", { type: "image/png" });
const table = new File(["order,city\nPB-3101,Lyon"], "returns.csv", { type: "text/csv" });
const chatOf = (page: Awaited<ReturnType<typeof open>>) => page.state.opened[page.main()]!.chat;
/** What the model read last, without what it is always told. */
const read = () => model.doStreamCalls.at(-1)!.prompt.filter(({ role }) => role !== "system") as { role: string; content: { type: string; text?: string; mediaType?: string }[] }[];

test("a message carries files, the assistant reads them, and the page shows them again", async () => {
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  const give = (file: File) => page.as(() => page.assistant.giveFile(id, file, `blob:${file.name}`));
  const files = [await give(picture), await give(table)];
  await page.as(() => chatOf(page).sendMessage({ parts: [...files, { type: "text", text: "Can we claim this?" }] }));

  const [asked, answer] = page.screen(id);
  assert.ok(asked?.kind === "you" && answer?.kind === "assistant");
  assert.equal(asked.text, "Can we claim this?");
  assert.deepEqual(asked.files?.map(({ filename, mediaType }) => [filename, mediaType]), [["bent-fork.png", "image/png"], ["returns.csv", "text/csv"]]);
  assert.match(answer.text, /^I got bent-fork\.png and returns\.csv\./u);
  assert.deepEqual(read()[0]!.content.map(({ type, text, mediaType }) => text ?? `${type} ${mediaType}`), [
    `File "bent-fork.png":`, "file image/png", `File "returns.csv":\n\norder,city\nPB-3101,Lyon`, "Can we claim this?",
  ]);
  assert.equal(await page.as(() => page.assistant.addressOf(id, files[0]!)), "blob:bent-fork.png", "this tab has it already");

  // Another tab asks for it.
  const later = await open(ada);
  const [again] = await later.show(id);
  assert.ok(again?.kind === "you");
  const address = await later.as(() => later.assistant.addressOf(id, again.files![1]!));
  assert.equal(await (await fetch(address)).text(), "order,city\nPB-3101,Lyon");
});

test("the assistant still knows what was said, and has the files, later in the conversation", async () => {
  const page = await open(ada);
  const id = page.main();
  const screen = await page.say(id, "Remember that I like short answers");
  assert.match(words(screen).join("\n"), /Remembered/u);
  const before = read();
  assert.deepEqual(before.filter(({ role }) => role === "user").map(({ content }) => content.at(-1)!.text), ["Can we claim this?", "Remember that I like short answers"]);
  assert.ok(before[0]!.content.some(({ type }) => type === "file"));
  // Asking again leaves out the answer that there was.
  await page.as(() => chatOf(page).regenerate());
  assert.deepEqual(read().findLast(({ role }) => role === "user")!.content.at(-1)!.text, "Remember that I like short answers");

  // The next model call has the results of the tools too, which a model needs beside each call.
  await page.say(id, "Who is away?");
  const calls = read().flatMap(({ content }) => content).filter(({ type }) => type === "tool-call" || type === "tool-result");
  assert.ok(calls.length);
  assert.equal(calls.filter(({ type }) => type === "tool-call").length, calls.length / 2);
});

test("only the person who gave a file can read it", async () => {
  const una = await member(ada, "Una");
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  const { url } = await page.as(() => page.assistant.giveFile(id, table, "blob:table"));
  const path = `/api/agent/chats/${id}/files/${url.split(":")[1]}`;
  const mine = await call("GET", path, { cookie: ada });
  assert.deepEqual([mine.status, mine.headers.get("content-disposition"), mine.headers.get("x-content-type-options")], [200, "attachment", "nosniff"]);
  assert.equal((await call("GET", path, { cookie: una.cookie })).status, 404);
  assert.equal((await call("GET", path)).status, 401);
  const theirs = await call("POST", "/api/agent/chat", { cookie: una.cookie, body: { chatId: id, message: { id: "m1", role: "user", parts: [{ type: "file", url, mediaType: "text/csv" }] } } });
  assert.equal(theirs.status, 400);
});

test("a file that can't go along says why", async () => {
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  const why = (file: File) => page.as(() => page.assistant.giveFile(id, file, "").then(() => undefined, error => whyNot(error, "Pebble")));
  assert.equal(await why(new File(["<html>"], "page.html", { type: "text/html" })), "Pebble can't read this kind of file.");
  assert.equal(await why(new File([new Uint8Array(5_000_001)], "big.pdf", { type: "application/pdf" })), "Too large. A file like this can have 5 MB.");

  const large = async (name: string, byte: number): Promise<FileUIPart> => page.as(() => page.assistant.giveFile(id, new File([new Uint8Array(4_000_000).fill(byte)], name, { type: "application/pdf" }), ""));
  await page.as(async () => chatOf(page).sendMessage({ parts: [await large("one.pdf", 1), await large("two.pdf", 2)] }));
  assert.equal(whyNot(chatOf(page).error, "Pebble"), "That is too much for one message. All files together can have 7 MB.");
  assert.equal(whyNot(new LittleAgentError("", 400, { code: "model_cannot_read_pdfs" } as never), "Pebble"), "Pebble can't read PDFs.");
  assert.equal(whyNot(new Error("offline"), "Pebble"), undefined);
});

test("older files make room for the newest", async () => {
  const page = await open(ada);
  const id = page.main();
  await page.show(id);
  for (const [name, byte] of [["november.pdf", 1], ["december.pdf", 2]] as const) {
    const part = await page.as(() => page.assistant.giveFile(id, new File([new Uint8Array(4_000_000).fill(byte)], name, { type: "application/pdf" }), ""));
    await page.as(() => chatOf(page).sendMessage({ parts: [part] }));
  }
  const about = read().flatMap(({ content }) => content).flatMap(({ text }) => text?.startsWith("File ") ? text.split("\n")[0]! : []);
  assert.ok(about.includes(`File "december.pdf":`));
  assert.ok(about.includes(`File "november.pdf": it was given to you earlier, and is not here any more.`));
});

test("a file is known by its type, or by its name when the browser has no type for it", () => {
  assert.equal(mediaTypeOf({ mediaType: "", filename: "Notes.MD" }), "text/markdown");
  assert.equal(mediaTypeOf({ mediaType: "text/plain", filename: "orders.csv" }), "text/csv");
  assert.equal(mediaTypeOf({ mediaType: "application/pdf" }), "application/pdf");
  assert.equal(mediaTypeOf({ mediaType: "image/svg+xml", filename: "logo.svg" }), undefined);
  assert.equal(mediaTypeOf({ mediaType: "text/html", filename: "page.txt" }), "text/plain");
  assert.equal(kindOf({ mediaType: "application/octet-stream", filename: "plan.xlsx" }), "Spreadsheet");
});
