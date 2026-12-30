import { z } from "zod";
import type { MarkdownChange } from "./markdown.ts";
import type { PdfChange } from "./pdf.ts";
import type { SheetChange } from "./sheet.ts";
import type { SlideChange } from "./slides.ts";
import { Unreadable } from "./unreadable.ts";
import type { WordChange } from "./word.ts";

// The assistant writes the changes of a document by hand. These say what is wrong with one, so it can correct it.

const color = z.string(), value = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const cells = z.array(z.array(value)), words = z.array(z.array(z.string()));
const chart = z.strictObject({
  kind: z.enum(["columns", "bars", "lines", "area", "pie", "ring"]), title: z.string().optional(), stacked: z.boolean().optional(), colors: z.array(color).optional(), format: z.string().optional(),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
});
const page = z.strictObject({ size: z.enum(["A4", "Letter", "A3", "A5", "Legal"]), landscape: z.boolean(), margins: z.number(), header: z.string(), footer: z.string(), pageNumbers: z.boolean() }).partial();
const blockFormat = z.strictObject({
  style: z.string(), bold: z.boolean(), italic: z.boolean(), underline: z.boolean(), strike: z.boolean(), color, highlight: z.string(), size: z.number(), font: z.string(),
  align: z.enum(["left", "center", "right", "justify"]), list: z.enum(["bullets", "numbers", "none"]), spaceBefore: z.number(), spaceAfter: z.number(), lineSpacing: z.number(), indent: z.number(), newPage: z.boolean(),
}).partial();
const row = z.array(z.string());

/** Each kind of change, by the word that only it has. The first one that fits is meant. */
type Checks = [word: string, check: z.ZodType][];
const word: Checks = [
  ["replace", z.strictObject({ replace: z.string().min(1), with: z.string(), block: z.int().optional(), all: z.boolean().optional() })],
  ["after", z.strictObject({ after: z.int().min(0), markdown: z.string().optional(), picture: z.string().optional(), chart: chart.optional(), width: z.number().optional() })],
  ["delete", z.strictObject({ delete: z.int(), to: z.int().optional() })],
  ["table", z.strictObject({ table: z.int(), row: z.int().optional(), column: z.int().optional(), text: z.string().optional(), format: blockFormat.optional(), addRow: row.optional(), addColumn: row.optional(), deleteRow: z.int().optional(), deleteColumn: z.int().optional() })],
  ["format", z.strictObject({ format: blockFormat, block: z.int(), to: z.int().optional() })],
  ["page", z.strictObject({ page })],
  ["block", z.strictObject({ block: z.int(), to: z.int().optional(), markdown: z.string() })],
];
const markdown: Checks = [
  word[0]!, ["after", z.strictObject({ after: z.int().min(0), markdown: z.string().optional(), picture: z.string().optional() })], word[2]!, word.at(-1)!,
];

const sheet = z.string().optional(), axis = z.strictObject({ at: z.union([z.int(), z.string()]), count: z.int().optional() });
const cellFormat = {
  bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.boolean().optional(), strike: z.boolean().optional(), color: color.optional(), fill: color.optional(), size: z.number().optional(), font: z.string().optional(),
  align: z.enum(["left", "center", "right"]).optional(), vertical: z.enum(["top", "middle", "bottom"]).optional(), wrap: z.boolean().optional(), number: z.string().optional(), border: z.enum(["all", "outside", "top", "bottom", "none"]).optional(),
};
const inSheet: Checks = [
  ["set", z.strictObject({ sheet, set: z.record(z.string(), value) })],
  ["rows", z.strictObject({ sheet, rows: cells, at: z.string().optional() })],
  ["clear", z.strictObject({ sheet, clear: z.string() })],
  ["format", z.strictObject({ sheet, format: z.string(), ...cellFormat })],
  ["widths", z.strictObject({ sheet, widths: z.record(z.string(), z.union([z.number(), z.literal("fit")])) })],
  ["heights", z.strictObject({ sheet, heights: z.record(z.string(), z.union([z.number(), z.literal("fit")])) })],
  ["hide", z.strictObject({ sheet, hide: z.string() })], ["show", z.strictObject({ sheet, show: z.string() })],
  ...["insertRows", "deleteRows", "insertColumns", "deleteColumns"].map((name): Checks[number] => [name, z.strictObject({ sheet, [name]: axis })]),
  ["copy", z.strictObject({ sheet, copy: z.string(), to: z.string(), from: sheet, only: z.enum(["look", "values"]).optional() })],
  ["moveDrawing", z.strictObject({ sheet, moveDrawing: z.int().min(1), at: z.string(), right: z.number().optional(), down: z.number().optional(), width: z.number().optional(), height: z.number().optional() })], ["dropDrawing", z.strictObject({ sheet, dropDrawing: z.int().min(1) })],
  ["merge", z.strictObject({ sheet, merge: z.string() })], ["unmerge", z.strictObject({ sheet, unmerge: z.string() })],
  ["freeze", z.strictObject({ sheet, freeze: z.string().nullable() })], ["filter", z.strictObject({ sheet, filter: z.string().nullable() })],
  ["sort", z.strictObject({ sheet, sort: z.string(), by: z.string(), down: z.boolean().optional(), order: z.array(z.int().min(0)).optional() })],
  ["chart", z.strictObject({ sheet, chart: chart.omit({ rows: true }), data: z.string(), at: z.string().optional(), width: z.number().optional(), height: z.number().optional() })],
  ["picture", z.strictObject({ sheet, picture: z.string(), at: z.string(), width: z.number().optional() })],
  ["addSheet", z.strictObject({ sheet, addSheet: z.string() })], ["rename", z.strictObject({ sheet, rename: z.string() })], ["remove", z.strictObject({ sheet: z.string(), remove: z.literal(true) })],
];

const place = { x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional() }, slide = z.int(), shape = z.int();
const shapeFormat = z.strictObject({
  bold: z.boolean(), italic: z.boolean(), underline: z.boolean(), size: z.number(), color, font: z.string(), align: z.enum(["left", "center", "right"]), vertical: z.enum(["top", "middle", "bottom"]), fill: color, line: color, lineWidth: z.number(), bullets: z.boolean(),
}).partial();
const look = z.strictObject({ accent: color, dark: z.boolean(), font: z.string() }).partial();
const newSlide = z.strictObject({ layout: z.string(), title: z.string(), body: z.string(), second: z.string(), notes: z.string(), table: words, chart, picture: z.string(), background: color }).partial();
const slides: Checks = [
  ["replace", z.strictObject({ replace: z.string().min(1), with: z.string(), slide: slide.optional() })],
  ["addSlide", z.strictObject({ addSlide: newSlide, after: z.int().min(0).optional() })],
  ["theme", z.strictObject({ theme: look })],
  ["addRow", z.strictObject({ slide, shape, addRow: row, row: z.int().optional() })],
  ["deleteRow", z.strictObject({ slide, shape, deleteRow: z.int() })],
  ["row", z.strictObject({ slide, shape, row: z.int(), column: z.int(), text: z.string() })],
  ["add", z.strictObject({ slide, add: z.enum(["text", "rectangle", "rounded", "ellipse", "triangle", "arrow", "chevron", "line"]), text: z.string().optional(), format: shapeFormat.optional(), ...place })],
  ["picture", z.strictObject({ slide, picture: z.string(), ...place })], ["table", z.strictObject({ slide, table: words, ...place })], ["chart", z.strictObject({ slide, chart, ...place })],
  ["notes", z.strictObject({ slide, notes: z.string() })], ["background", z.strictObject({ slide, background: color })],
  ["copySlide", z.strictObject({ slide, copySlide: z.literal(true) })], ["removeSlide", z.strictObject({ slide, removeSlide: z.literal(true) })], ["moveTo", z.strictObject({ slide, moveTo: z.int().min(1) })],
  ["move", z.strictObject({ slide, shape, move: z.strictObject({ ...place, turn: z.number().optional() }) })], ["format", z.strictObject({ slide, shape, format: shapeFormat })], ["order", z.strictObject({ slide, shape, order: z.enum(["front", "back"]) })],
  ["copy", z.strictObject({ slide, shape, copy: z.literal(true) })], ["remove", z.strictObject({ slide, shape, remove: z.literal(true) })], ["text", z.strictObject({ slide, shape, text: z.string() })],
];

const at = { page: z.int(), x: z.number(), y: z.number() };
const pdf: Checks = [
  ["fill", z.strictObject({ fill: z.record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())])) })], ["flatten", z.strictObject({ flatten: z.literal(true) })],
  ["append", z.strictObject({ append: z.string(), pages: z.string().optional(), after: z.int().min(0).optional() })],
  ["removePages", z.strictObject({ removePages: z.string() })], ["rotate", z.strictObject({ rotate: z.string(), by: z.union([z.literal(90), z.literal(180), z.literal(270)]) })],
  ["highlight", z.strictObject({ highlight: z.string().min(1), page: z.int().optional(), color: color.optional(), note: z.string().optional() })],
  ["pages", z.strictObject({ pages: z.string() })], ["note", z.strictObject({ note: z.string(), ...at })],
  ["text", z.strictObject({ text: z.string(), ...at, size: z.number().optional(), color: color.optional(), width: z.number().optional() })], ["picture", z.strictObject({ picture: z.string(), ...at, width: z.number().optional() })],
];

function checked<Change>(checks: Checks, changes: unknown[]) {
  return changes.map((change, at) => {
    const has = (name: string) => typeof change === "object" && change !== null && name in change;
    const [name, check] = checks.find(([name]) => has(name)) ?? [];
    if (!check) throw new Unreadable(`Change ${at + 1} is none that this file takes. Each one has one of: ${checks.map(([name]) => name).join(", ")}. The documents skill has them all.`);
    const result = check.safeParse(change);
    if (result.success) return result.data as Change;
    const [{ path, message }] = result.error.issues as [z.core.$ZodIssue];
    throw new Unreadable(`Change ${at + 1} (${name}) is not right${path.length ? ` at "${path.join(".")}"` : ""}: ${message}.`);
  });
}
export const wordChanges = (changes: unknown[]) => checked<WordChange>(word, changes);
export const markdownChanges = (changes: unknown[]) => checked<MarkdownChange>(markdown, changes);
export const sheetChanges = (changes: unknown[]) => checked<SheetChange>(inSheet, changes);
export const slideChanges = (changes: unknown[]) => checked<SlideChange>(slides, changes);
export const pdfChanges = (changes: unknown[]) => checked<PdfChange>(pdf, changes);

/** What a new document is made from. */
export const newDocument = z.strictObject({
  name: z.string().trim().min(1).max(200).describe('What people see, such as "Offer for Mori Cycles". Its ending says what it is, and is added when it is missing.'),
  word: z.strictObject({ markdown: z.string().describe("The whole text in Markdown: # headings, lists, tables, **bold**."), page: page.optional() }).optional().describe("A Word document."),
  markdown: z.string().optional().describe("A page of text in Markdown that people read and change here, such as notes, a plan or a guide."),
  sheets: z.array(z.strictObject({ name: z.string().optional(), rows: cells.describe('The first row has the names of the columns. A formula begins with "=", such as "=SUM(B2:B5)".') })).min(1).optional().describe("An Excel workbook, sheet by sheet."),
  slides: z.array(newSlide).min(1).optional().describe("A PowerPoint deck, slide by slide."),
  look: look.optional().describe("For a deck: its main color, a font, and whether it is dark."),
  pdf: z.array(z.strictObject({ document: z.string(), pages: z.string().optional() })).min(1).optional().describe("One PDF from other PDFs and pictures, by their ids."),
  copy: z.string().optional().describe("The id of a document to begin from, such as a template or an earlier letter."),
  changes: z.array(z.record(z.string(), z.json())).optional().describe("More to do to it at once, as in change_document."),
});
export type NewDocument = z.infer<typeof newDocument>;
/** The assistant wrote it, so it hears where it went wrong. */
export function checkedDocument(draft: unknown): NewDocument {
  const result = newDocument.safeParse(draft);
  if (result.success) return result.data;
  const [{ path, message }] = result.error.issues as [z.core.$ZodIssue];
  throw new Unreadable(`The document is not right${path.length ? ` at "${path.join(".")}"` : ""}: ${message}.`);
}
