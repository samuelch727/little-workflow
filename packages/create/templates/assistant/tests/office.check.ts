import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { documentIn, documentsIn, withDocuments } from "../lib/document-links.ts";
import { charts, flowchart, mistakesInText } from "../lib/drawings.ts";
import { errorsIn, newWorkbook, changeWorkbook, sheetText } from "../lib/office/calculate.ts";
import { checkedDocument } from "../lib/office/checks.ts";
import { changeMarkdown, readText, writeText } from "../lib/office/markdown.ts";
import { parse, type Picture } from "../lib/office/package.ts";
import { changePdf, makePdf, pdfText } from "../lib/office/pdf.ts";
import { withHeights } from "../lib/office/sheet.ts";
import { changeSlides, makeSlides, moreSlides, slidesText } from "../lib/office/slides.ts";
import { changeWord, makeWord, moreWord, wordMarkdown, wordText } from "../lib/office/word.ts";
import { finishedOf } from "../lib/writing.ts";

/** The files themselves, without the app around them: what is written can be read again, and Office can open it. */

const picture: Picture = { mediaType: "image/png", data: Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), letter => letter.charCodeAt(0)) };
const chart = { kind: "columns" as const, title: "Sales", rows: [["", "Sold"], ["City 2", 6], ["Trail 5", 4]] };
const partOf = (file: Uint8Array, name: string) => strFromU8(unzipSync(file)[name]!);

const known = new Set([
  ...["wordprocessingml", "spreadsheetml", "presentationml", "drawingml"].map(each => `http://schemas.openxmlformats.org/${each}/2006/main`),
  ...["chart", "picture", "wordprocessingDrawing", "spreadsheetDrawing"].map(each => `http://schemas.openxmlformats.org/drawingml/2006/${each}`),
  ...["content-types", "relationships", "metadata/core-properties"].map(each => `http://schemas.openxmlformats.org/package/2006/${each}`),
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.org/dc/terms/", "http://purl.org/dc/elements/1.1/", "http://www.w3.org/2001/XMLSchema-instance",
]);
/** Office calls a file damaged when a part has an address it doesn't know, or when nothing says what a part is. */
function opens(file: Uint8Array) {
  const parts = unzipSync(file), types = strFromU8(parts["[Content_Types].xml"]!);
  for (const [name, data] of Object.entries(parts)) {
    assert(types.includes(`PartName="/${name}"`) || types.includes(`Extension="${name.split(".").at(-1)}"`) || name === "[Content_Types].xml", `${name} has no type`);
    if (!/\.(?:xml|rels)$/u.test(name)) continue;
    parse(strFromU8(data));
    for (const [, address] of strFromU8(data).matchAll(/xmlns(?::\w+)?="([^"]+)"/gu)) assert(known.has(address!), `${name} names ${address}`);
    if (name.endsWith(".rels")) for (const [, target] of strFromU8(data).matchAll(/Target="([^"]+)"(?! TargetMode="External")/gu)) {
      const from = name.replace(/_rels\/[^/]+$/u, ""), path = new URL(target!, `http://x/${from}`).pathname.slice(1);
      if (!/^https?:/u.test(target!)) assert(parts[path], `${name} points to ${path}, which is not there`);
    }
  }
  return file;
}

const letter = "# Offer for Mori\n\nThank you for your **visit**.\n\n## What you get\n\n- Twelve City 2\n- A stand\n\n| Model | Price |\n| --- | ---: |\n| City 2 | 890 |\n\n## Delivery\n\nIn March, see [our page](https://fern.example).";

test("a Word document has what was written, and pictures, charts and headers that Word opens", () => {
  const word = opens(changeWord(makeWord({ markdown: letter, page: { header: "Fern & Co", footer: "Lyon", pageNumbers: true } }), [{ after: 1, picture: "x", width: 4 }, { after: 2, chart }], () => picture));
  const text = wordText(word);
  assert.match(text, /^Header: Fern & Co\nFooter: Lyon/u);
  assert.match(text, /1 \(Title\): Offer for Mori\n2: \[picture\]\n3: Thank you for your \*\*visit\*\*\.\n4: \[chart\]\n5: # What you get/u);
  assert.match(text, /\| Model \| Price \|\n\| --- \| ---: \|\n\| City 2 \| 890 \|\n\d+: # Delivery/u, "a heading after a table needs no empty line above it");
  assert.match(text, /\[our page\]\(https:\/\/fern\.example\)/u);
});

test("changes to a Word document keep how it looks, and count from what was read", () => {
  const before = makeWord({ markdown: "# Notes\n\nWe open on **Monday**.\n\nWe close at six.\n\n| A | B |\n|---|---|\n| 1 | 2 |" });
  const after = opens(changeWord(before, [{ delete: 3 }, { replace: "Monday", with: "Tuesday" }, { table: 4, column: 2, format: { align: "right" } }, { table: 4, addRow: ["3", "4"] }, { after: 2, markdown: "## Later" }]));
  assert.equal(wordMarkdown(after), "Notes\n\nWe open on **Tuesday**.\n\n## Later\n\n| A | B |\n| --- | ---: |\n| 1 | 2 |\n| 3 | 4 |");
  assert.throws(() => changeWord(before, [{ block: 9, markdown: "x" }]), /There is no block 9\. They go from 1 to 5/u);
  assert.throws(() => changeWord(before, [{ replace: "Sunday", with: "x" }]), /"Sunday" is not in the document/u);
  const width = (file: Uint8Array) => Number(/<w:tblW w:w="(\d+)"/u.exec(partOf(file, "word/document.xml"))![1]);
  assert(width(changeWord(before, [{ page: { landscape: true } }])) > width(before), "a table as wide as the page stays so");
});

test("a Word document that is written piece by piece ends like one that is written at once", () => {
  const pieces = letter.split(/\n\n(?=##)/u);
  const written = pieces.slice(1).reduce((file, piece) => moreWord(file, piece, { titled: true }), makeWord({ markdown: pieces[0]! }));
  assert.equal(wordText(opens(written)), wordText(makeWord({ markdown: letter })));
});

test("a workbook works out its formulas, and they follow what moves", () => {
  const plan = newWorkbook([{ name: "Plan", rows: [["Part", "Price", "Units", "Cost"], ["Chain", 18, 10, "=B2*C2"], ["Tyre", 25, 4, "=B3*C3"], ["Total", null, null, "=SUM(D2:D3)"]] }]);
  assert.match(sheetText(opens(plan)), /280/u);
  const changed = opens(changeWorkbook(plan, [{ set: { C2: 20 } }, { insertRows: { at: 2 } }, { rows: [["Saddle", 35, 1, "=B2*C2"]], at: "A2" }, { set: { D5: "=SUM(D2:D4)" } }, { chart: { kind: "columns" }, data: "A1:B4", at: "F2" }]));
  const text = sheetText(changed);
  assert.match(text, /495/u);
  assert.deepEqual(errorsIn(changed), []);
  assert.deepEqual(errorsIn(changeWorkbook(plan, [{ set: { E2: "=B2/0" } }])).length, 1);
  assert.throws(() => changeWorkbook(plan, [{ sheet: "Pln", set: { A1: 1 } }]), /Pln/u);
});

test("a row is as high as its words need, unless somebody chose its height", () => {
  const rows = [["Spare parts from January to March"], ["Part", "Price without the tax"], ["Chain", 18]];
  const heights = (file: Uint8Array) => [...partOf(file, "xl/worksheets/sheet1.xml").matchAll(/<row r="(\d+)"(?:[^>]* ht="([\d.]+)")?/gu)].map(([, row, height]) => [Number(row), height && Number(height) > 15.1]);
  const changes = withHeights([{ format: "A1", size: 16 }, { widths: { "A:B": 10 } }, { format: "A2:B2", wrap: true }]);
  assert.deepEqual(heights(newWorkbook([{ rows }], changes)), [[1, true], [2, true], [3, undefined]]);
  const chosen = changeWorkbook(newWorkbook([{ rows }]), withHeights([{ heights: { 2: 15 } }, { format: "A2:B2", wrap: true }]));
  assert.match(partOf(chosen, "xl/worksheets/sheet1.xml"), /<row r="2"[^>]*ht="15"/u);
});

test("a column of days is as wide as a day", () => {
  const file = partOf(newWorkbook([{ rows: [["Day", "Hours"], ["2027-01-15", 3]] }]), "xl/worksheets/sheet1.xml");
  assert.match(file, /<c r="A2"[^>]*><v>46402</u);
  assert(Number(/<col min="1"[^>]* width="([\d.]+)"/u.exec(file)![1]) > 10);
});

test("slides have their words, charts, tables and notes, also when they come one by one", () => {
  const slides = [{ title: "Monday" }, { title: "City 2 sells best", body: "- Six sold\n- **Two** left", chart, notes: "Say why." }, { title: "Who does what", table: [["Who", "Sold*"], ["Ada", "3"]] }, { title: "The stand", picture: "x" }];
  const whole = opens(makeSlides({ slides }, () => picture));
  const text = slidesText(whole);
  for (const words of ["Monday", "City 2 sells best", "**Two** left", "Say why.", "| Ada | 3 |"]) assert(text.includes(words), words);
  assert.match(partOf(whole, "ppt/slides/slide3.xml"), /b="1"[^>]*>(?:(?!<a:t>).)*<a:t>Sold\*/u, "a star is no mark, so the head stays bold");
  const pieces = slides.slice(1).reduce((file, slide) => moreSlides(file, [slide], () => picture), makeSlides({ slides: slides.slice(0, 1) }));
  assert.equal(slidesText(opens(pieces)), text);
  const moved = slidesText(opens(changeSlides(whole, [{ replace: "Monday", with: "Tuesday" }, { slide: 3, moveTo: 1 }])));
  assert(moved.indexOf("Who does what") < moved.indexOf("Tuesday"));
});

test("a PDF is put together, written on, and loses its pages", async () => {
  const one = await makePdf([{ picture }, { picture }, { picture }]);
  assert.match(await pdfText(one), /^3 pages/u);
  const changed = await changePdf(one, [{ text: "Checked by Ada", page: 1, x: 10, y: 10, size: 14 }, { removePages: "2" }]);
  assert.match(await pdfText(changed), /^2 pages[\s\S]*Checked by Ada/u);
  await assert.rejects(changePdf(one, [{ removePages: "1-3" }]));
});

test("Markdown changes only where it was asked to", () => {
  const text = "# Plan\n\nWe start in May.\n\n* one\n* two\n";
  assert.equal(readText(changeMarkdown(writeText(text), [{ replace: "May", with: "June" }, { after: 2, markdown: "We end in July." }])), "# Plan\n\nWe start in June.\n\nWe end in July.\n\n* one\n* two\n");
});

const drawing = (language: string, text: string) => `\`\`\`${language}\n${text}\n\`\`\``;
test("a mistake in a flowchart or a chart is found where it is", async () => {
  assert.deepEqual(await mistakesInText([drawing("mermaid", flowchart), ...charts.map(([, text]) => drawing("little-ui", text)), drawing("js", "flowchart TD\n A[")].join("\n\n")), []);
  const [box, name, data, ...more] = await mistakesInText(["# Plan", drawing("mermaid", "flowchart TD\n  A[One --> B"), drawing("little-ui", "<BarChrt />"), `- In a list:\n\n  ${drawing("little-ui", 'const { data } = useQuery("orders")').replaceAll("\n", "\n  ")}`].join("\n\n"));
  assert.match(box!, /^Block 2: .*line 2.*\n?/u);
  assert.match(name!, /^Block 3: .*<BarChrt>/u);
  assert.match(data!, /^Block 4: A document reads no data/u);
  assert.deepEqual(more, []);
});

test("what a skill shows as an example of a drawing can be drawn", async () => {
  assert.deepEqual(await mistakesInText(readFileSync(new URL("../agents/assistant/skills/documents/SKILL.md", import.meta.url), "utf8")), []);
});

test("what the assistant writes is only taken once a piece is whole", async () => {
  const half = (input: object, end: string) => { const text = JSON.stringify(input); return finishedOf(text.slice(0, text.indexOf(end) + end.length)); };
  const word = { name: "Offer", word: { markdown: "# Offer\n\nThank you.\n\nWe deliver in March.\n\nKind regards" } };
  assert.equal(await half(word, "# Off"), undefined);
  assert.deepEqual(await half(word, "deliver"), { name: "Offer", word: { markdown: "# Offer\n\nThank you.\n\n" } });
  const slides = { name: "Monday", slides: [{ title: "One" }, { title: "Two", body: "- a" }, { title: "Three" }] };
  assert.deepEqual(await half(slides, "- a\"}"), { name: "Monday", slides: [{ title: "One" }] });
  assert.deepEqual(await half(slides, "Thr"), { name: "Monday", slides: [{ title: "One" }, { title: "Two", body: "- a" }] });
});

test("documents go along with a message as links in front of the words", () => {
  const documents = [{ id: "3f9a51c0-0000-4000-8000-000000000001", name: "budget (new).xlsx" }, { id: "3f9a51c0-0000-4000-8000-000000000002", name: "Offer.docx" }];
  const text = withDocuments(documents, "Compare them.");
  assert.deepEqual(documentsIn(text), { documents, words: "Compare them." });
  assert.deepEqual(documentsIn("See [this](https://x.example)"), { documents: [], words: "See [this](https://x.example)" });
  assert.equal(documentIn(`/documents/${documents[0]!.id}`), documents[0]!.id);
});

test("the assistant reads what is wrong with a document it wrote, and where", () => {
  assert.throws(() => checkedDocument({ name: "x", slides: [{ title: "a", chart: { kind: "donut" } }] }), /slides.*chart.*kind/su);
  assert.throws(() => checkedDocument({ word: { markdown: "x" } }), /name/u);
});
