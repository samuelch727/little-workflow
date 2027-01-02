import { closeSync, openSync, writeSync } from "node:fs";
import { strToU8, Zip, ZipDeflate } from "fflate";
import { isMoment } from "./dates.ts";
import { fileNames } from "./page-file-refs.ts";
import type { Whole } from "./store.ts";

// Writes tables into an Excel file, a few rows at a time, so a table of half a million rows needs no more memory than a
// small one. Documents are made with `office/`, which has the whole file in its hands.

/** What Excel has room for in one sheet, and in one cell. */
const mostRows = 1_048_575, mostLetters = 32_767;
const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main", office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", pack = "http://schemas.openxmlformats.org/package/2006";
const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// 1 is the head of a table, 2 a day and 3 a moment.
const styles = `${head}<styleSheet xmlns="${main}"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/></numFmts><fonts count="2"><font><sz val="10"/><color rgb="FF18181B"/><name val="Arial"/><family val="2"/></font><font><b/><sz val="10"/><color rgb="FF18181B"/><name val="Arial"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF4F4F3"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/></styleSheet>`;

const escaped = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, "").replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
const lettersOf = (column: number): string => column < 26 ? String.fromCharCode(65 + column) : lettersOf(Math.floor(column / 26) - 1) + lettersOf(column % 26);

/** Excel counts days, as the clock on the wall shows them. */
const serial = (at: number) => Math.floor(at / 1000) / 86_400 + 25_569;
const day = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?)?$/u;

function cell(name: string, value: unknown, moment: boolean) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" && moment) return `<c r="${name}" s="3"><v>${serial(value - new Date(value).getTimezoneOffset() * 60_000)}</v></c>`;
  if (typeof value === "number" || typeof value === "bigint") return Number.isFinite(Number(value)) ? `<c r="${name}"><v>${value}</v></c>` : "";
  const text = value instanceof Uint8Array ? `${value.length} bytes` : fileNames(value) || (typeof value === "object" ? JSON.stringify(value) : String(value));
  const at = day.test(text) ? Date.parse(text.length > 10 ? `${text.replace(" ", "T")}Z` : text) : NaN;
  if (!Number.isNaN(at)) return `<c r="${name}" s="${text.length > 10 ? 3 : 2}"><v>${serial(at)}</v></c>`;
  return `<c r="${name}" t="inlineStr"><is><t xml:space="preserve">${escaped(text.slice(0, mostLetters))}</t></is></c>`;
}

/** The XML of one sheet, piece by piece. Says how many rows went into it. */
async function* sheetXml({ columns, rows }: Whole, count: (rows: number) => void) {
  const first: unknown[][] = [], each = rows(), rest = Symbol.asyncIterator in each ? each[Symbol.asyncIterator]() : each[Symbol.iterator]();
  // SQLite begins again when it is asked for more after the last row.
  let next = await rest.next();
  for (; !next.done && first.length < 200; next = await rest.next()) first.push(next.value);
  const moments = columns.map((_, column) => isMoment(first.map(row => row[column])));
  const wide = columns.map((name, column) => Math.min(60, Math.max(name.length + 2, moments[column] ? 17 : 0, ...first.map(row => String(row[column] ?? "").length + 2))));
  yield `${head}<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>`
    + `${columns.length ? `<cols>${wide.map((width, at) => `<col min="${at + 1}" max="${at + 1}" width="${width}" customWidth="1"/>`).join("")}</cols>` : ""}<sheetData>`
    + `<row r="1">${columns.map((name, at) => `<c r="${lettersOf(at)}1" s="1" t="inlineStr"><is><t>${escaped(name)}</t></is></c>`).join("")}</row>`;
  const names = columns.map((_, at) => lettersOf(at));
  let row = 1, xml = "";
  const line = (values: unknown[]) => { row++; xml += `<row r="${row}">${names.map((name, at) => cell(`${name}${row}`, values[at], moments[at]!)).join("")}</row>`; };
  for (const values of first) line(values);
  for (; !next.done && row <= mostRows; next = await rest.next()) {
    line(next.value);
    if (xml.length > 500_000) { yield xml; xml = ""; }
  }
  count(row - 1);
  yield `${xml}</sheetData></worksheet>`;
}

/** Writes them to `path`, each into a sheet of its own. Gives how many rows each has. */
export async function writeTables(path: string, sheets: Whole[]): Promise<number[]> {
  const file = openSync(path, "w"), counts: number[] = [], taken = new Set<string>();
  const names = sheets.map(({ name }) => {
    const clean = name.replace(/[\\/?*[\]:]/gu, " ").slice(0, 31).trim() || "Sheet";
    let free = clean;
    for (let count = 2; taken.has(free.toLowerCase()); count++) free = `${clean.slice(0, 27)} ${count}`;
    taken.add(free.toLowerCase());
    return free;
  });
  try {
    const zip = new Zip((error, data) => { if (error) throw error; writeSync(file, data); });
    const add = async (name: string, pieces: Iterable<string> | AsyncIterable<string>) => {
      const part = new ZipDeflate(name, { level: 6 });
      zip.add(part);
      for await (const piece of pieces) part.push(strToU8(piece));
      part.push(new Uint8Array(), true);
    };
    const type = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
    await add("[Content_Types].xml", [`${head}<Types xmlns="${pack}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}styles+xml"/>${names.map((_, at) => `<Override PartName="/xl/worksheets/sheet${at + 1}.xml" ContentType="${type}worksheet+xml"/>`).join("")}</Types>`]);
    await add("_rels/.rels", [`${head}<Relationships xmlns="${pack}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
    await add("xl/workbook.xml", [`${head}<workbook xmlns="${main}" xmlns:r="${office}"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="17000"/></bookViews><sheets>${names.map((name, at) => `<sheet name="${escaped(name)}" sheetId="${at + 1}" r:id="rId${at + 1}"/>`).join("")}</sheets></workbook>`]);
    await add("xl/_rels/workbook.xml.rels", [`${head}<Relationships xmlns="${pack}/relationships">${names.map((_, at) => `<Relationship Id="rId${at + 1}" Type="${office}/worksheet" Target="worksheets/sheet${at + 1}.xml"/>`).join("")}<Relationship Id="rId${names.length + 1}" Type="${office}/styles" Target="styles.xml"/></Relationships>`]);
    await add("xl/styles.xml", [styles]);
    for (const [at, sheet] of sheets.entries()) await add(`xl/worksheets/sheet${at + 1}.xml`, sheetXml(sheet, count => { counts[at] = count; }));
    zip.end();
  } finally { closeSync(file); }
  return counts;
}
