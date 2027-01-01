import assert from "node:assert/strict";
import { basename, dirname } from "node:path/posix";
import test from "node:test";
import type { UIMessage } from "ai";
import { strToU8, zipSync } from "fflate";
import { readFiles } from "../agents/assistant/files.ts";
import { entriesOf } from "../lib/entries.ts";
import { fileCalled } from "../lib/files.ts";
import { newWorkbook } from "../lib/office/calculate.ts";
import { changePdf, makePdf } from "../lib/office/pdf.ts";
import { wordsIn } from "../lib/office/read.ts";
import { makeSlides } from "../lib/office/slides.ts";
import { makeWord } from "../lib/office/word.ts";
import { fileInZip, namesInZip } from "../lib/zips.ts";

/** What people send in a zip, and what the assistant reads of it without the page. */

const picture = { mediaType: "image/png" as const, data: Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), letter => letter.charCodeAt(0)) };
const scan = await makePdf([{ picture }]);
const pdf = await changePdf(scan, [{ text: "Ada Spoke. Bike mechanic in Ghent for 6 years, and before that in Lyon.", page: 1, x: 10, y: 10, size: 14 }]);
const word = makeWord({ markdown: "# Tao Lin\n\nSales in Lyon for 2 years" });
const inner = zipSync({ "Una_CV.md": strToU8("# Una Reed\n\nWelder") });
const zip = zipSync({ "week 1/Ada_CV.pdf": pdf, "week 1/Tao_CV.docx": word, "older.zip": inner, "__MACOSX/week 1/._Ada_CV.pdf": strToU8("x"), "week 1/.DS_Store": strToU8("x") });
const disk: Record<string, Uint8Array> = { "/attachments/applicants.zip": zip, "/session/notes/a.txt": strToU8("First"), "/session/notes/deep/b.csv": strToU8("order,city\nPB-1,Lyon"), "/session/broken.zip": strToU8("no zip") };

const files = {
  read: async (path: string) => disk[path] ? { content: disk[path] } : Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
  list: async (path: string) => Object.keys(disk).filter(each => each.startsWith(`${path}/`)).map(path => ({ path, kind: "file", name: basename(path), parent: dirname(path) })),
};
type Read = { file: string; name: string; text: string; scan?: boolean; problem?: string };
const read = async (...paths: string[]) => {
  const options = { toolCallId: "test", messages: [], context: {}, files, session: { id: "ada.main" } };
  return (await readFiles().execute!({ paths }, options as never) as { files: Read[] }).files;
};

test("one call reads all that is in a zip, and the zips in it, without what a Mac hides there", async () => {
  assert.deepEqual(namesInZip(zip), ["week 1/Ada_CV.pdf", "week 1/Tao_CV.docx", "older.zip"]);
  const all = await read("/attachments/applicants.zip");
  assert.deepEqual(all.map(({ file }) => file), ["/attachments/applicants.zip/week 1/Ada_CV.pdf", "/attachments/applicants.zip/week 1/Tao_CV.docx", "/attachments/applicants.zip/older.zip/Una_CV.md"]);
  for (const [at, words] of [/Bike mechanic in Ghent for 6 years/u, /Sales in Lyon for 2 years/u, /Welder/u].entries()) assert.match(all[at]!.text, words);
  assert(all.every(({ scan, problem }) => !scan && !problem));
});

test("one file or one folder of a zip can be read alone, and a folder outside of one too", async () => {
  assert.deepEqual((await read("/attachments/applicants.zip/week 1/Tao_CV.docx")).map(({ name }) => name), ["Tao_CV.docx"]);
  assert.deepEqual((await read("/attachments/applicants.zip/week 1/")).map(({ name }) => name), ["Ada_CV.pdf", "Tao_CV.docx"]);
  assert.deepEqual((await read("/attachments/applicants.zip/older.zip/Una_CV.md")).map(({ name }) => name), ["Una_CV.md"]);
  assert.deepEqual((await read("/session/notes", "/session/notes/a.txt")).map(({ name, text }) => [name, text]), [["a.txt", "First"], ["b.csv", "order,city\nPB-1,Lyon"]], "each file once");
});

test("a file that can't be read says why, and the others are read all the same", async () => {
  const [missing, broken, notes] = await read("/session/nothing.pdf", "/session/broken.zip", "/session/notes/a.txt");
  assert.match(missing!.problem!, /no such file/u);
  assert.match(broken!.problem!, /can't be opened/u);
  assert.equal(notes!.text, "First");
  assert.match((await read("/attachments/applicants.zip/Zoe_CV.pdf"))[0]!.problem!, /no file "Zoe_CV\.pdf" in this zip/u);
  assert.throws(() => fileInZip(zip, "Zoe_CV.pdf"), /no file "Zoe_CV\.pdf"/u);
});

test("the words of each kind of office file are read, and a picture says that it is one", async () => {
  const sheet = newWorkbook([{ name: "Stock", rows: [["Model", "Left", "Sold"], ["City 2", 6, "=B2*2"]] }]);
  const table = (await wordsIn("stock.xlsx", sheet)).text;
  for (const words of ["Model", "City 2", "12"]) assert(table.includes(words), `${words} is in ${table}`);
  assert.match((await wordsIn("plan.pptx", makeSlides({ slides: [{ title: "Spring", body: "Order frames" }] }))).text, /Spring[\s\S]*Order frames/u);
  assert.equal((await wordsIn("scan.pdf", scan)).scan, true);
  assert.equal((await wordsIn("scan.png", picture.data)).scan, true);
});

test("the assistant finds a file that was sent by its name, by its place in the shell, and in a zip", () => {
  const sent = (id: string, ...names: string[]) => ({ id, role: "user", parts: names.map(filename => ({ type: "file", filename, mediaType: "application/zip", url: `littledb:file:${id}${"0".repeat(63)}` })) }) as UIMessage;
  const messages = [sent("a", "applicants.zip"), sent("b", "applicants.zip", "offer.pdf")];
  const found = (name: string) => { const each = fileCalled(messages, name); return each && [each.file.url.at("littledb:file:".length), each.inside].filter(Boolean); };
  assert.deepEqual(found("offer.pdf"), ["b"]);
  assert.deepEqual(found("applicants.zip/week 1/Ada_CV.pdf"), ["b", "week 1/Ada_CV.pdf"], "the newest one of that name");
  assert.deepEqual(found("/attachments/applicants.zip/Ada_CV.pdf"), ["a", "Ada_CV.pdf"], "in the shell the first one keeps its name");
  assert.deepEqual(found("/attachments/applicants-b0000000.zip/Ada_CV.pdf"), ["b", "Ada_CV.pdf"]);
  assert.equal(found("offer.pdf/Ada_CV.pdf"), undefined);
  assert.equal(found("nothing.pdf"), undefined);
});

test("an offer to make a workflow stands under the answer, wherever the assistant made it", () => {
  const input = { job: "applicants report", noticed: "You asked for this report three times.", better: "Next time you only drop the zip." };
  const drawn = (state: string) => entriesOf([
    { id: "q", role: "user", parts: [{ type: "text", text: "Here are this week's applicants" }] },
    { id: "a", role: "assistant", parts: [{ type: "tool-offer_workflow", toolCallId: "offer", state, input, output: "The card stands under your answer" }, { type: "text", text: "Ada and Tao fit." }] },
  ] as UIMessage[], { asked: () => false, working: false });
  assert.deepEqual(drawn("output-available").map(({ kind }) => kind), ["you", "assistant", "offer"]);
  assert.partialDeepStrictEqual(drawn("output-available").at(-1), { ...input, call: "offer" });
  assert.deepEqual(drawn("input-streaming").map(({ kind }) => kind), ["you", "assistant"]);
});
