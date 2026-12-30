import { initSync, Workbook as Calculator, type Worksheet } from "@dukelib/sheets-wasm";
import { installed } from "./installed.ts";
import { insert, kid, make, setAll } from "./package.ts";
import { lettersOf, rangeAt, type Range } from "./references.ts";
import { changeSheet, makeWorkbook, readable, Workbook, type NewSheet, type SheetChange, type Value } from "./sheet.ts";
import { Unreadable } from "./unreadable.ts";
import type { Picture } from "./package.ts";

// Works out what the formulas of a workbook give. It runs on the server, because it needs a program of its own.

let ready = false;
function calculator(bytes: Uint8Array) {
  if (!ready) initSync({ module: installed("@dukelib/sheets-wasm/duke_sheets_wasm_bg.wasm") });
  ready = true;
  try { return Calculator.fromBytes(bytes); } catch (error) { throw new Unreadable(`Excel's formulas can't be worked out here: ${String(error).replace(/^Error: /u, "")}`); }
}

/** Puts the result of every formula into the file, for programs that only show it. */
export function calculated(bytes: Uint8Array): Uint8Array {
  const book = new Workbook(bytes);
  if (!book.sheets.some(sheet => [...sheet.cells()].some(({ element }) => kid(element, "x:f")))) return bytes;
  const results = calculator(bytes);
  try {
    results.calculate({ maxThreads: 1 });
    for (const sheet of book.sheets) {
      const page = results.getSheetByName(sheet.name);
      for (const { row, column, element } of sheet.cells()) {
        const formula = kid(element, "x:f");
        if (!formula) continue;
        book.file.edit(sheet.path);
        const value = page.getCalculatedValueAt(row - 1, column - 1), last = kid(element, "x:v");
        if (last) element.removeChild(last);
        const text = value.is_number ? String(value.asNumber()) : value.is_boolean ? value.asBoolean() ? "1" : "0" : value.is_error ? value.asError() : value.is_text ? value.asText() : undefined;
        setAll(element, { t: value.is_boolean ? "b" : value.is_error ? "e" : value.is_text ? "str" : undefined });
        if (text !== undefined) insert(element, make(element, "x:v", {}, text), formula.nextSibling);
        value.free();
      }
      page.free();
    }
  } finally { results.free(); }
  return book.save();
}

export const changeWorkbook = (bytes: Uint8Array, changes: SheetChange[], findPicture?: (name: string) => Picture) => calculated(changeSheet(bytes, changes, findPicture));
export const newWorkbook = (sheets: NewSheet[], changes?: SheetChange[]) => calculated(makeWorkbook(sheets, changes));

/** What is wrong with the formulas now, for whoever wrote them. */
export function errorsIn(bytes: Uint8Array): string[] {
  const book = new Workbook(bytes);
  return book.sheets.flatMap(sheet => [...sheet.cells()].flatMap(({ row, column, element }) => element.getAttribute("t") === "e" && kid(element, "x:f") ? [`${sheet.name}!${lettersOf(column)}${row}: ${kid(element, "x:v")?.textContent} from =${readable(kid(element, "x:f")!.textContent ?? "")}`] : []));
}

/** A workbook as the assistant reads it: every sheet with its cells, or one range of one sheet. */
export function sheetText(bytes: Uint8Array, { sheet: only, range, most = 40_000 }: { sheet?: string; range?: string; most?: number } = {}) {
  const book = new Workbook(bytes), shown = calculator(bytes), lines: string[] = [];
  try {
    shown.calculate({ maxThreads: 1 });
    for (const sheet of only === undefined ? book.sheets : [book.sheet(only)]) {
      const { used } = sheet, page = shown.getSheetByName(sheet.name);
      const wanted = range === undefined ? used : rangeAt(range);
      if (range !== undefined && !wanted) throw new Unreadable(`"${range}" is not a range of cells. Write it as "A1:C5".`);
      const more = [
        page.visibility !== "visible" && "hidden", ...book.file.links(sheet.path).filter(({ type }) => type === "table").map(({ path }) => `table ${book.file.root(path!).getAttribute("displayName")} at ${book.file.root(path!).getAttribute("ref")}`),
        ...chartsOf(book, sheet.path), book.file.links(sheet.path).some(({ type }) => type === "pivotTable") && "a pivot table",
      ].filter(Boolean);
      lines.push(`${lines.length ? "\n" : ""}## ${sheet.name}${used ? `, ${lettersOf(used.from.column)}${used.from.row}:${lettersOf(used.to.column)}${used.to.row}` : ", empty"}${more.length ? ` (${more.join("; ")})` : ""}`);
      if (wanted && used) lines.push(...grid(page, { from: { row: Math.max(wanted.from.row, 1), column: wanted.from.column }, to: { row: Math.min(wanted.to.row, used.to.row), column: Math.min(wanted.to.column, used.to.column) } }, most - lines.join("\n").length));
      page.free();
    }
  } finally { shown.free(); }
  return lines.join("\n");
}

const chartsOf = (book: Workbook, path: string) => {
  const drawing = book.file.linkedAs(path, "drawing");
  const links = drawing ? book.file.links(drawing) : [];
  const count = (type: string, one: string, many: string) => { const number = links.filter(link => link.type === type).length; return number ? [number === 1 ? one : `${number} ${many}`] : []; };
  return [...count("chart", "a chart", "charts"), ...count("image", "a picture", "pictures")];
};

/** A cell as it is shown. A formula has its result behind it. */
function grid(page: Worksheet, { from, to }: Range, most: number) {
  const columns = Array.from({ length: Math.max(0, to.column - from.column + 1) }, (_, at) => from.column + at);
  const lines = [`row | ${columns.map(lettersOf).join(" | ")}`];
  let length = lines[0]!.length;
  for (let row = from.row; row <= to.row; row++) {
    const cells = columns.map(column => {
      const text = page.getFormattedValueAt(row - 1, column - 1).replace(/\s*\n\s*/gu, "⏎").trim(), formula = page.getFormulaAt(row - 1, column - 1);
      return formula ? `=${readable(formula.replace(/^=/u, ""))} → ${text}` : text;
    });
    if (!cells.some(Boolean)) continue;
    const line = `${row} | ${cells.join(" | ")}`;
    length += line.length + 1;
    if (length > most) { lines.push(`It goes on to row ${to.row}. Read the rest with a range, such as "${lettersOf(from.column)}${row}:${lettersOf(to.column)}${Math.min(to.row, row + 200)}".`); break; }
    lines.push(line);
  }
  return lines;
}

/** A CSV file as a workbook. */
export function workbookOfCsv(text: string, name: string) {
  const separator = [",", ";", "\t"].map(each => ({ each, count: text.split("\n", 1)[0]!.split(each).length })).sort((a, b) => b.count - a.count)[0]!.each;
  const rows: Value[][] = [[]];
  let field = "", quoted = false;
  const end = () => { const trimmed = field.trim(); rows.at(-1)!.push(trimmed === "" ? null : /^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/u.test(trimmed) ? Number(trimmed) : /^=/u.test(field) ? `'${field}` : field); field = ""; };
  const clean = text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  for (let at = 0; at < clean.length; at++) {
    const letter = clean[at]!;
    if (quoted) { if (letter !== '"') field += letter; else if (clean[at + 1] === '"') { field += '"'; at++; } else quoted = false; }
    else if (letter === '"' && !field) quoted = true;
    else if (letter === separator) end();
    else if (letter === "\n") { end(); rows.push([]); }
    else field += letter;
  }
  end();
  while (rows.length && rows.at(-1)!.every(each => each === null)) rows.pop();
  return newWorkbook([{ name: name.replace(/[\\/?*[\]:]/gu, " ").slice(0, 31).trim() || "Sheet1", rows }]);
}
