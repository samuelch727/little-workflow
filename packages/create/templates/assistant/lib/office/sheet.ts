import { chartPart, type Chart } from "./chart.ts";
import { add, all, attribute, drop, escaped, hex, insert, isNamed, kid, kids, make, OfficeFile, parse, putIn, setAll, setText, type Element, type Picture } from "./package.ts";
import { sizeOfPicture } from "./picture.ts";
import { cellAt, copied, isInside, lastColumn, lastRow, lettersOf, mapReferences, moved, nameOf, nameOfRange, rangeAt, shifted, shiftFormula, type Cell, type Range, type Shift } from "./references.ts";
import { blankSheet, blankWorkbook } from "./sheet-blank.ts";
import { Unreadable } from "./unreadable.ts";

// Excel workbooks. The numbers in them are worked out in `calculate.ts` after a change.

export type Value = string | number | boolean | null;
export type CellFormat = {
  bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; color?: string; fill?: string; size?: number; font?: string;
  align?: "left" | "center" | "right"; vertical?: "top" | "middle" | "bottom"; wrap?: boolean; number?: string; border?: "all" | "outside" | "top" | "bottom" | "none";
};
type Axis = { at: number | string; count?: number };
/** What the assistant and the person's own buttons can do in a sheet. */
export type SheetChange = { sheet?: string } & (
  | { set: Record<string, Value> }
  | { rows: Value[][]; at?: string }
  | { clear: string }
  | { format: string } & CellFormat
  | { widths: Record<string, number | "fit"> }
  | { heights: Record<string, number | "fit"> }
  | { hide: string } | { show: string }
  | { insertRows: Axis } | { deleteRows: Axis } | { insertColumns: Axis } | { deleteColumns: Axis }
  /** To a cell, or to a range that it fills over and over. `from` is the sheet it comes from, when that is another one. */
  | { copy: string; to: string; from?: string; only?: "look" | "values" }
  | { merge: string } | { unmerge: string }
  | { freeze: string | null }
  | { filter: string | null }
  /** `order` has for each row which one goes there, counted from 0, when somebody worked it out already. */
  | { sort: string; by: string; down?: boolean; order?: number[] }
  | { chart: Omit<Chart, "rows">; data: string; at?: string; width?: number; height?: number }
  | { picture: string; at: string; width?: number }
  /** The first chart or picture of a sheet is 1. `right` and `down` are centimeters from the corner of the cell. */
  | { moveDrawing: number; at: string; right?: number; down?: number; width?: number; height?: number } | { dropDrawing: number }
  | { addSheet: string } | { rename: string } | { remove: true }
);

const sheetOrder = ["sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "sheetCalcPr", "sheetProtection", "protectedRanges", "scenarios", "autoFilter", "sortState", "dataConsolidate", "customSheetViews", "mergeCells", "phoneticPr", "conditionalFormatting", "dataValidations", "hyperlinks", "printOptions", "pageMargins", "pageSetup", "headerFooter", "rowBreaks", "colBreaks", "customProperties", "cellWatches", "ignoredErrors", "smartTags", "drawing", "legacyDrawing", "legacyDrawingHF", "drawingHF", "picture", "oleObjects", "controls", "webPublishItems", "tableParts", "extLst"];
const emu = 360_000;

export class Workbook {
  readonly file: OfficeFile;
  readonly main: string;
  #sheets = new Map<string, Sheet>();
  #styles?: Styles;

  constructor(bytes: Uint8Array) {
    this.file = new OfficeFile(bytes);
    this.main = this.file.main;
    if (!this.file.has(this.main) || !kid(this.file.root(this.main), "x:sheets")) throw new Unreadable("This is not an Excel workbook, or it is in the strict format. Save it again as an ordinary .xlsx.");
  }

  #entries = () => kids(kid(this.file.root(this.main), "x:sheets")!, "x:sheet").map(element => ({ element, name: element.getAttribute("name")!, path: this.file.linked(this.main, attribute(element, "r:id") ?? null)! }));
  /** Those with cells. A chart can be a sheet of its own. */
  get names() { return this.#entries().filter(({ path }) => path?.includes("worksheets/") || path && isNamed(this.file.root(path), "x:worksheet")).map(({ name }) => name); }
  get styles() { return this.#styles ??= new Styles(this); }
  /** Old workbooks from a Mac count days from 1904. */
  get is1904() { return /^(?:1|true)$/u.test(attribute(kid(this.file.root(this.main), "x:workbookPr"), "date1904") ?? ""); }

  sheet(name?: string): Sheet {
    const { names } = this;
    const wanted = name === undefined ? names[0] : names.find(each => each === name) ?? names.find(each => each.toLowerCase() === name.trim().toLowerCase());
    if (wanted === undefined) throw new Unreadable(`There is no sheet "${name}". This workbook has: ${names.join(", ")}.`);
    const known = this.#sheets.get(wanted) ?? new Sheet(this, wanted, this.#entries().find(each => each.name === wanted)!.path);
    this.#sheets.set(wanted, known);
    return known;
  }
  get sheets() { return this.names.map(name => this.sheet(name)); }

  addSheet(name: string) {
    checkName(name, this.#entries().map(each => each.name));
    const path = this.file.free("xl/worksheets/sheet", "xml");
    this.file.addPart(path, blankSheet, "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml");
    const id = this.file.link(this.main, "worksheet", path);
    const sheets = kid(this.file.edit(this.main), "x:sheets")!;
    add(sheets, "x:sheet", { name, sheetId: Math.max(0, ...kids(sheets).map(each => Number(each.getAttribute("sheetId")))) + 1, "r:id": id });
    return this.sheet(name);
  }

  rename(sheet: Sheet, name: string) {
    checkName(name, this.names.filter(each => each !== sheet.name));
    const { name: old } = sheet;
    this.eachFormula(formula => renamedIn(formula, old, name));
    this.file.edit(this.main);
    this.#entries().find(each => each.name === old)!.element.setAttribute("name", name);
    this.#sheets.clear();
  }

  remove(sheet: Sheet) {
    if (this.names.length === 1) throw new Unreadable("A workbook keeps at least one sheet.");
    const root = this.file.edit(this.main), entries = this.#entries(), at = entries.findIndex(each => each.name === sheet.name), { element, path } = entries[at]!;
    const isIt = (name: string | undefined) => name?.toLowerCase() === sheet.name.toLowerCase();
    this.eachFormula(formula => mapReferences(formula, (name, of) => isIt(of) ? "#REF!" : name));
    for (const each of all(root, "x:definedName")) {
      const local = Number(each.getAttribute("localSheetId") ?? -1);
      if (local === at) drop(each); else if (local > at) each.setAttribute("localSheetId", String(local - 1));
    }
    for (const view of all(root, "x:workbookView")) for (const name of ["activeTab", "firstSheet"]) if (Number(view.getAttribute(name) ?? 0) >= at) view.setAttribute(name, String(Math.max(0, Number(view.getAttribute(name) ?? 0) - 1)));
    this.file.unlink(this.main, attribute(element, "r:id")!);
    drop(element);
    this.file.remove(path);
    this.#sheets.clear();
  }

  /** Changes every formula in the workbook: in cells, names, charts, rules and tables. `sheet` is where it stands. */
  eachFormula(change: (formula: string, sheet?: string) => string) {
    const put = (each: Element, sheet?: string) => { const old = each.textContent ?? "", next = change(old, sheet); if (next !== old) setText(each, next); };
    for (const each of all(this.file.edit(this.main), "x:definedName")) put(each);
    for (const sheet of this.sheets) {
      const root = this.file.edit(sheet.path);
      for (const each of all(root, "f")) put(each, sheet.name);
      for (const name of ["formula", "formula1", "formula2"]) for (const each of sheet.around(name)) put(each, sheet.name);
      const drawing = this.file.linkedAs(sheet.path, "drawing");
      if (!drawing) continue;
      for (const { type, path } of this.file.links(drawing)) if (/^chart/u.test(type) && path) for (const each of all(this.file.edit(path), "f")) put(each, sheet.name);
    }
  }

  save() {
    // Excel works everything out again when it opens the file, and so does LibreOffice.
    const root = this.file.edit(this.main);
    setAll(kid(root, "x:calcPr") ?? putIn(root, make(root, "x:calcPr"), ["fileVersion", "fileSharing", "workbookPr", "workbookProtection", "bookViews", "sheets", "functionGroups", "externalReferences", "definedNames", "calcPr"]), { fullCalcOnLoad: 1 });
    // The order in which Excel worked out the old formulas.
    const chain = this.file.links(this.main).find(({ type }) => type === "calcChain");
    if (chain?.path) { this.file.unlink(this.main, chain.id); this.file.remove(chain.path); }
    return this.file.save();
  }
}

/** Every cell as it was saved, without working out a formula again. For that there is `sheetText`, which needs a program that only the server has. */
export function savedCells(bytes: Uint8Array) {
  const book = new Workbook(bytes);
  return book.sheets.map(sheet => {
    const rows = new Map<number, string[]>();
    for (const { row, column, element } of sheet.cells()) {
      const value = sheet.value(element);
      if (value === null || value === "") continue;
      const shown = sheet.shown(element).replace(/\s*\n\s*/gu, "⏎");
      rows.set(row, [...rows.get(row) ?? [], `${lettersOf(column)}: ${shown}`]);
    }
    return [`## ${sheet.name}`, ...[...rows].map(([row, cells]) => `${row} | ${cells.join(" | ")}`)].join("\n");
  }).join("\n\n");
}
/** Excel counts days, and the time is a part of a day. */
export function dayOf(number: number) {
  const [day, time] = new Date(Math.round((number - 25_569) * 86_400) * 1000).toISOString().slice(0, 19).split("T"), short = time!.replace(/:00$/u, "");
  return number < 1 ? short : short === "00:00" ? day! : `${day} ${short}`;
}

/** A formula after a sheet got another name. */
export function renamedIn(formula: string, old: string, name: string) {
  const quoted = /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name) && !rangeAt(name) ? name : `'${name.replaceAll("'", "''")}'`;
  return formula.replace(/"(?:[^"]|"")*"|(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!/gu, (whole: string, first?: string, second?: string) => (first?.replaceAll("''", "'") ?? second)?.toLowerCase() === old.toLowerCase() ? `${quoted}!` : whole);
}

function checkName(name: string, taken: string[]) {
  if (!name.trim() || name.length > 31 || /[\\/?*[\]:]/u.test(name) || /^'|'$/u.test(name)) throw new Unreadable(`Excel doesn't take "${name}" as the name of a sheet. It has at most 31 letters, and none of \\ / ? * [ ] :`);
  if (taken.some(each => each.toLowerCase() === name.toLowerCase())) throw new Unreadable(`There is a sheet "${name}" already.`);
}

/** A sheet and its cells. */
export class Sheet {
  readonly book: Workbook;
  readonly name: string;
  readonly path: string;
  #rows?: Map<number, Element>;
  #cells = new Map<number, Map<number, Element>>();
  #shared?: string[];

  constructor(book: Workbook, name: string, path: string) { this.book = book; this.name = name; this.path = path; }

  get root() { return this.book.file.root(this.path); }
  get #data() { return kid(this.root, "x:sheetData")!; }

  /** Everything of a name that isn't in a cell. */
  around = (name: string) => kids(this.root).flatMap(each => isNamed(each, "x:sheetData") ? [] : [...isNamed(each, name) ? [each] : [], ...all(each, name)]);

  /** Rows and cells can leave out their number. Then they come after the one before. */
  #index() {
    if (this.#rows) return this.#rows;
    let last = 0;
    this.#rows = new Map(kids(this.#data, "x:row").map(row => { last = Number(row.getAttribute("r")) || last + 1; return [last, row]; }));
    return this.#rows;
  }
  #cellsIn(row: number) {
    const known = this.#cells.get(row);
    if (known) return known;
    const element = this.#index().get(row);
    let last = 0;
    const cells = new Map(element ? kids(element, "x:c").map(cell => { last = cellAt(cell.getAttribute("r") ?? "")?.column ?? last + 1; return [last, cell] as const; }) : []);
    if (element) this.#cells.set(row, cells);
    return cells;
  }
  forget() { this.#rows = undefined; this.#cells.clear(); }

  /** Every cell that is in the file, row by row. */
  *cells(within?: Range): Generator<Cell & { element: Element }> {
    for (const row of [...this.#index().keys()].sort((a, b) => a - b)) {
      if (within && (row < within.from.row || row > within.to.row)) continue;
      for (const [column, element] of this.#cellsIn(row)) if (!within || isInside({ row, column }, within)) yield { row, column, element };
    }
  }
  find = ({ row, column }: Cell) => this.#cellsIn(row).get(column);

  /** The cells with something in them. */
  get used(): Range | undefined {
    let found: Range | undefined;
    for (const { row, column, element } of this.cells()) {
      if (!kid(element, "x:v") && !kid(element, "x:f") && !kid(element, "x:is")) continue;
      found = found ? { from: { row: Math.min(found.from.row, row), column: Math.min(found.from.column, column) }, to: { row: Math.max(found.to.row, row), column: Math.max(found.to.column, column) } } : { from: { row, column }, to: { row, column } };
    }
    return found;
  }

  /** The place for a cell, in the order that Excel wants. */
  at(cell: Cell): Element {
    const known = this.find(cell);
    if (known) return known;
    if (cell.row > lastRow || cell.column > lastColumn || cell.row < 1 || cell.column < 1) throw new Unreadable("That is outside the sheet.");
    this.book.file.edit(this.path);
    const row = this.row(cell.row), cells = this.#cellsIn(cell.row);
    const made = make(row, "x:c", { r: nameOf(cell), s: row.getAttribute("customFormat") === "1" ? row.getAttribute("s") ?? undefined : this.#styleOfColumn(cell.column) });
    const after = [...cells.keys()].filter(column => column > cell.column);
    insert(row, made, after.length ? cells.get(Math.min(...after))! : kid(row, "x:extLst"));
    cells.set(cell.column, made);
    return made;
  }
  row(number: number): Element {
    const rows = this.#index(), known = rows.get(number);
    if (known) return known;
    this.book.file.edit(this.path);
    const made = make(this.root, "x:row", { r: number });
    let next: Element | undefined;
    if (rows.size && Math.max(...lastOf(rows)) > number) next = rows.get([...rows.keys()].filter(each => each > number).reduce((a, b) => Math.min(a, b)));
    insert(this.#data, made, next);
    rows.set(number, made);
    return made;
  }
  #styleOfColumn(column: number) {
    return this.#columns().find(each => Number(each.getAttribute("min")) <= column && Number(each.getAttribute("max")) >= column)?.getAttribute("style") ?? undefined;
  }
  #columns = () => { const cols = kid(this.root, "x:cols"); return cols ? kids(cols, "x:col") : []; };

  /** What stands in a cell as it was saved: a formula, or its value. */
  read(cell: Cell): Value {
    const element = this.find(cell);
    if (!element) return null;
    const formula = kid(element, "x:f");
    return formula?.textContent ? `=${formula.textContent}` : this.value(element);
  }
  value(element: Element): Value {
    const type = element.getAttribute("t"), text = kid(element, "x:v")?.textContent;
    if (type === "inlineStr") return all(kid(element, "x:is")!, "x:t").map(each => each.textContent).join("");
    if (text === undefined || text === null) return null;
    if (type === "s") return this.#strings()[Number(text)] ?? "";
    return type === "b" ? text === "1" : type === "str" || type === "e" || type === "d" ? text : Number(text);
  }
  #strings() {
    const path = this.book.file.linkedAs(this.book.main, "sharedStrings");
    return this.#shared ??= path && this.book.file.has(path) ? kids(this.book.file.root(path), "x:si").map(each => all(each, "x:t").filter(text => (text.parentNode as Element).localName !== "rPh").map(text => text.textContent).join("")) : [];
  }

  write(cell: Cell, value: Value) {
    const element = this.at(cell);
    this.book.file.edit(this.path);
    if (kid(element, "x:f")?.getAttribute("t") === "shared") this.unshare();
    for (const each of kids(element)) if (!isNamed(each, "x:extLst")) element.removeChild(each);
    setAll(element, { t: undefined, cm: undefined, vm: undefined });
    if (value === null || value === "") return;
    const put = (name: string, text: string) => element.appendChild(make(element, name, {}, text));
    if (typeof value === "number") { if (!Number.isFinite(value)) throw new Unreadable(`${value} is not a number that Excel has.`); put("x:v", String(value)); }
    else if (typeof value === "boolean") { setAll(element, { t: "b" }); put("x:v", value ? "1" : "0"); }
    else if (/^=./u.test(value)) put("x:f", formulaFor(whole(value.slice(1))));
    else if (/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?)?$/u.test(value) && !Number.isNaN(Date.parse(value.replace(" ", "T")))) {
      const date = Date.parse(value.length > 10 ? `${value.replace(" ", "T")}Z` : value) / 86_400_000 + 25_569;
      put("x:v", String(this.book.is1904 ? date - 1462 : date));
      const style = Number(element.getAttribute("s") ?? 0);
      if (this.book.styles.isGeneral(style)) setAll(element, { s: this.book.styles.with(style, { number: value.length > 10 ? "yyyy-mm-dd hh:mm" : "yyyy-mm-dd" }) });
    } else {
      setAll(element, { t: "inlineStr" });
      element.appendChild(make(element, "x:is", {}, make(element, "x:t", { "xml:space": "preserve" }, value.replace(/^'(?==|\d{4}-\d\d-\d\d)/u, ""))));
    }
  }

  /** Excel writes a formula that goes down a column only once. This writes it in each cell. */
  unshare() {
    const masters = new Map<string, Cell & { formula: string }>();
    for (const { row, column, element } of this.cells()) {
      const formula = kid(element, "x:f");
      if (formula?.getAttribute("t") !== "shared") continue;
      const id = formula.getAttribute("si")!;
      if (formula.textContent) masters.set(id, { row, column, formula: formula.textContent });
      const master = masters.get(id);
      if (master) setText(formula, copied(master.formula, row - master.row, column - master.column));
      setAll(formula, { t: undefined, si: undefined, ref: undefined });
    }
  }

  format(range: Range, format: CellFormat) {
    const { styles } = this.book, whole = range.to.row === lastRow || range.to.column === lastColumn;
    this.book.file.edit(this.path);
    // A whole column or row gets the look itself, so that cells which are still empty have it too.
    if (range.to.row === lastRow) for (let column = range.from.column; column <= range.to.column; column++) { const it = this.column(column); setAll(it, { style: styles.with(Number(it.getAttribute("style") ?? 0), format) }); }
    else if (range.to.column === lastColumn) for (let row = range.from.row; row <= range.to.row; row++) { const it = this.row(row); setAll(it, { s: styles.with(Number(it.getAttribute("s") ?? 0), format), customFormat: 1 }); }
    const change = (cell: Cell, element: Element) => {
      const side = format.border === "outside" ? { top: cell.row === range.from.row, bottom: cell.row === range.to.row, left: cell.column === range.from.column, right: cell.column === range.to.column } : undefined;
      setAll(element, { s: styles.with(Number(element.getAttribute("s") ?? 0), format, side) });
    };
    if (whole) for (const { element, ...cell } of this.cells(range)) change(cell, element);
    else for (let row = range.from.row; row <= range.to.row; row++) for (let column = range.from.column; column <= range.to.column; column++) change({ row, column }, this.at({ row, column }));
  }

  /** The element that says how one column looks. Excel has one for several at once, which is cut here. */
  column(number: number): Element {
    this.book.file.edit(this.path);
    const cols = kid(this.root, "x:cols") ?? putIn(this.root, make(this.root, "x:cols"), sheetOrder);
    const known = this.#columns().find(each => Number(each.getAttribute("min")) <= number && Number(each.getAttribute("max")) >= number);
    if (!known) return insert(cols, make(cols, "x:col", { min: number, max: number, width: 9.14 }), this.#columns().find(each => Number(each.getAttribute("min")) > number));
    const min = Number(known.getAttribute("min")), max = Number(known.getAttribute("max"));
    if (min < number) { const before = known.cloneNode(true) as Element; setAll(before, { max: number - 1 }); insert(cols, before, known); }
    if (max > number) { const after = known.cloneNode(true) as Element; setAll(after, { min: number + 1 }); insert(cols, after, known.nextSibling); }
    setAll(known, { min: number, max: number });
    return known;
  }
  setWidth(column: number, width: number) { setAll(this.column(column), { width: Math.max(0, Math.min(255, width)), customWidth: 1, hidden: undefined, bestFit: undefined }); }

  /** Whole rows or whole columns that nobody sees. */
  hide({ from, to }: Range, hidden: boolean) {
    if (from.column === 1 && to.column === lastColumn) for (let row = from.row; row <= Math.min(to.row, hidden ? to.row : Math.max(from.row, this.lastKnown)); row++) setAll(this.row(row), { hidden: hidden ? 1 : undefined, ...!hidden && this.row(row).getAttribute("ht") === "0" && { ht: undefined, customHeight: undefined } });
    else for (let column = from.column; column <= to.column; column++) {
      const it = this.column(column);
      setAll(it, { hidden: hidden ? 1 : undefined, ...!hidden && Number(it.getAttribute("width") ?? 1) === 0 && { width: 9.14, customWidth: undefined } });
    }
    this.book.file.edit(this.path);
  }
  /** The last row that the file has something about. */
  get lastKnown() { return lastOf(this.#index())[0]!; }

  /** What somebody reads there. Excel keeps a day as a number. */
  shown(element: Element) {
    const value = this.value(element), { styles, is1904 } = this.book;
    return typeof value === "number" && Math.abs(value) < 3_000_000 && styles.isDate(Number(element.getAttribute("s") ?? 0)) ? dayOf(is1904 ? value + 1462 : value) : String(value ?? "");
  }

  /** About as wide as what is in it. */
  fit(column: number, counts = (_row: number) => true) {
    let widest = 0;
    for (const { element, row } of this.cells({ from: { row: 1, column }, to: { row: lastRow, column } })) {
      if (!counts(row)) continue;
      const text = this.shown(element);
      const bold = this.book.styles.isBold(Number(element.getAttribute("s") ?? 0));
      for (const line of text.split("\n")) widest = Math.max(widest, [...line].reduce((sum, letter) => sum + (letter > "\u2E7F" ? 2 : 1), 0) * (bold ? 1.1 : 1));
    }
    if (widest) this.setWidth(column, Math.min(60, Math.max(8, widest + 3)));
  }

  /** As high as the words in it need, which can be big or go over several lines. Where somebody chose a height, it stays. */
  fitRows({ from, to }: Range) {
    const { styles } = this.book, merged = kids(kid(this.root, "x:mergeCells") ?? this.root, "x:mergeCell").map(each => rangeAt(each.getAttribute("ref")!)!);
    const widths = this.#columns().map(each => ({ min: Number(each.getAttribute("min")), max: Number(each.getAttribute("max")), width: Number(each.getAttribute("width") ?? 9.14) }));
    const needs = new Map<number, number>(), usual = styles.letters(0).size;
    for (const { element, ...cell } of this.cells({ from: { row: from.row, column: 1 }, to: { row: to.row, column: lastColumn } })) {
      const { size, wrap, bold } = styles.letters(Number(element.getAttribute("s") ?? 0));
      if (size <= 11 && !wrap && to.row === lastRow) continue;
      const wide = Math.max(1, (widths.find(({ min, max }) => cell.column >= min && cell.column <= max)?.width ?? 9.14) - 0.7) * usual / size / (bold ? 1.1 : 1);
      const value = this.value(element), lines = value === null || value === undefined ? 0 : !wrap ? 1 : merged.some(each => isInside(cell, each)) || typeof value !== "string" ? 1 : value.split("\n").reduce((sum, line) => sum + linesOf(line, wide), 0);
      needs.set(cell.row, Math.max(needs.get(cell.row) ?? 0, Math.max(1, lines) * size * 1.364));
    }
    for (const [number, height] of needs) {
      const row = this.row(number);
      if (row.getAttribute("customHeight") === "1" || row.getAttribute("customHeight") === "true") continue;
      setAll(row, { ht: height > 15.1 ? Math.round(height * 4) / 4 : undefined });
    }
    if (needs.size) this.book.file.edit(this.path);
  }

  /** Puts rows or columns in, or takes them away. What points to a cell goes on pointing to it. */
  shift(shift: Shift) {
    const { file } = this.book;
    if (file.links(this.path).some(({ type }) => type === "pivotTable")) throw new Unreadable(`"${this.name}" has a pivot table. Rows and columns move there only in Excel itself.`);
    for (const sheet of this.book.sheets) if ([...all(sheet.root, "x:f")].some(each => each.getAttribute("t") === "shared")) { file.edit(sheet.path); sheet.unshare(); }
    const { axis, at, count } = shift, isIt = (name: string | undefined) => name?.toLowerCase() === this.name.toLowerCase();
    const root = file.edit(this.path);
    const last = this.used?.to[axis] ?? 0;
    if (count > 0 && last + count > (axis === "row" ? lastRow : lastColumn)) throw new Unreadable("There is no room for that in the sheet.");
    this.book.eachFormula((formula, sheet) => shiftFormula(formula, shift, of => of === undefined ? isIt(sheet) : isIt(of)));

    // The cells themselves, from the end, so nothing stands in the way.
    for (const [number, row] of [...this.#index()]) {
      if (axis === "row") {
        const next = moved(number, shift);
        if (next === undefined) { drop(row); continue; }
        if (next !== number) { for (const [column, cell] of this.#cellsIn(number)) setAll(cell, { r: nameOf({ row: next, column }) }); setAll(row, { r: next }); }
      } else {
        for (const [column, cell] of this.#cellsIn(number)) { const next = moved(column, shift); if (next === undefined) drop(cell); else if (next !== column) setAll(cell, { r: nameOf({ row: number, column: next }) }); }
        setAll(row, { spans: undefined });
      }
    }
    this.forget();
    if (axis === "column") {
      const cols = this.#columns();
      for (const each of cols) {
        const name = shifted(`${lettersOf(Number(each.getAttribute("min")))}:${lettersOf(Number(each.getAttribute("max")))}`, shift), range = name && rangeAt(name);
        if (!range) drop(each); else setAll(each, { min: range.from.column, max: range.to.column });
      }
      if (cols.length && !this.#columns().length) drop(kid(root, "x:cols"));
    }
    // What names cells without being a formula.
    const move = (of: Element, name: string) => {
      const next = (of.getAttribute(name) ?? "").split(" ").map(each => shifted(each, shift)).filter(Boolean).join(" ");
      if (next) of.setAttribute(name, next);
      return Boolean(next);
    };
    for (const name of ["x:mergeCell", "x:hyperlink", "x:conditionalFormatting", "x:dataValidation", "x:protectedRange", "x:ignoredError", "x:autoFilter", "x:sortState", "x:sortCondition"]) {
      for (const each of this.around(name)) if (!move(each, each.hasAttribute("sqref") ? "sqref" : "ref")) drop(each);
    }
    for (const each of all(root, "x:f")) if (each.hasAttribute("ref") && !move(each, "ref")) setAll(each, { t: undefined, ref: undefined });
    for (const each of this.around("sqref")) { const next = (each.textContent ?? "").split(" ").map(name => shifted(name, shift)).filter(Boolean).join(" "); if (next) setText(each, next); else drop(each.localName === "sqref" ? each.parentNode as Element : each); }
    for (const [list, one] of [["x:mergeCells", "x:mergeCell"], ["x:hyperlinks", "x:hyperlink"], ["x:dataValidations", "x:dataValidation"]] as const) {
      const holds = kid(root, list), left = holds ? kids(holds, one).length : 0;
      if (holds && !left) drop(holds); else if (holds?.hasAttribute("count")) setAll(holds, { count: left });
    }
    drop(kid(root, "x:dimension"));

    for (const { type, path } of file.links(this.path)) {
      if (!path || !file.has(path)) continue;
      if (type === "drawing") {
        for (const end of ["xdr:from", "xdr:to"]) for (const each of all(file.edit(path), end)) {
          const place = kid(each, axis === "row" ? "xdr:row" : "xdr:col")!;
          setText(place, String((moved(Number(place.textContent) + 1, shift) ?? at) - 1));
        }
      } else if (type === "comments") { for (const each of all(file.edit(path), "x:comment")) if (!move(each, "ref")) drop(each); }
      else if (type === "vmlDrawing") {
        file.put(path, new TextDecoder().decode(file.bytes(path)).replace(axis === "row" ? /(<x:Row>)(\d+)(<\/x:Row>)/gu : /(<x:Column>)(\d+)(<\/x:Column>)/gu, (_, before: string, place: string, after: string) => `${before}${(moved(Number(place) + 1, shift) ?? at) - 1}${after}`));
      } else if (type === "table") this.#shiftTable(file.edit(path), shift);
    }
    if (count > 0 && at > 1) this.#dressLike(shift);
  }

  /** New rows and columns look like the one before them, as in Excel. */
  #dressLike({ axis, at, count }: Shift) {
    const like = axis === "row" ? { from: { row: at - 1, column: 1 }, to: { row: at - 1, column: lastColumn } } : { from: { row: 1, column: at - 1 }, to: { row: lastRow, column: at - 1 } };
    for (const { element, ...cell } of [...this.cells(like)]) {
      const style = element.getAttribute("s");
      if (style && style !== "0") for (let more = 1; more <= count; more++) setAll(this.at({ ...cell, [axis]: cell[axis] + more }), { s: style });
    }
  }

  #shiftTable(table: Element, shift: Shift) {
    const before = rangeAt(table.getAttribute("ref")!)!, name = shifted(table.getAttribute("ref")!, shift);
    if (!name) throw new Unreadable(`The table "${table.getAttribute("displayName")}" would be gone. Clear its cells instead.`);
    setAll(table, { ref: name });
    for (const each of [kid(table, "x:autoFilter"), kid(table, "x:sortState")]) if (each) { const next = shifted(each.getAttribute("ref")!, shift); if (next) setAll(each, { ref: next }); else drop(each); }
    const columns = kid(table, "x:tableColumns");
    if (shift.axis !== "column" || !columns) return;
    const list = kids(columns, "x:tableColumn");
    if (shift.count < 0) list.forEach((each, at) => { if (moved(before.from.column + at, shift) === undefined) drop(each); });
    else if (shift.at > before.from.column && shift.at <= before.to.column) {
      const taken = new Set(list.map(each => each.getAttribute("name"))), ids = Math.max(...list.map(each => Number(each.getAttribute("id"))));
      let number = 1;
      for (let at = 0; at < shift.count; at++) {
        while (taken.has(`Column${number}`)) number++;
        taken.add(`Column${number}`);
        insert(columns, make(table, "x:tableColumn", { id: ids + at + 1, name: `Column${number}` }), list[shift.at - before.from.column]!);
        this.write({ row: before.from.row, column: shift.at + at }, `Column${number}`);
      }
    }
    setAll(columns, { count: kids(columns).length });
  }

  merge(range: Range) {
    const root = this.book.file.edit(this.path), holds = kid(root, "x:mergeCells") ?? putIn(root, make(root, "x:mergeCells"), sheetOrder);
    if (kids(holds).some(each => overlap(rangeAt(each.getAttribute("ref")!)!, range))) throw new Unreadable(`Some of ${nameOfRange(range)} is merged already.`);
    add(holds, "x:mergeCell", { ref: nameOfRange(range) });
    setAll(holds, { count: kids(holds).length });
    for (const { element, ...cell } of this.cells(range)) if (nameOf(cell) !== nameOf(range.from) && this.read(cell) !== null) this.write(cell, null);
  }
  unmerge(range: Range) {
    const holds = kid(this.book.file.edit(this.path), "x:mergeCells");
    if (!holds) return;
    for (const each of kids(holds)) if (overlap(rangeAt(each.getAttribute("ref")!)!, range)) drop(each);
    if (kids(holds).length) setAll(holds, { count: kids(holds).length }); else drop(holds);
  }

  /** What is above and left of this cell stays while the rest moves. */
  freeze(cell: Cell | null) {
    const root = this.book.file.edit(this.path);
    const views = kid(root, "x:sheetViews") ?? putIn(root, make(root, "x:sheetViews"), sheetOrder), view = kid(views, "x:sheetView") ?? add(views, "x:sheetView", { workbookViewId: 0 });
    for (const each of [...kids(view, "x:pane"), ...kids(view, "x:selection")]) drop(each);
    if (!cell || cell.row === 1 && cell.column === 1) return;
    const pane = cell.row > 1 && cell.column > 1 ? "bottomRight" : cell.row > 1 ? "bottomLeft" : "topRight";
    insert(view, make(view, "x:selection", { pane }), view.firstChild);
    insert(view, make(view, "x:pane", { xSplit: cell.column > 1 ? cell.column - 1 : undefined, ySplit: cell.row > 1 ? cell.row - 1 : undefined, topLeftCell: nameOf(cell), activePane: pane, state: "frozen" }), view.firstChild);
  }

  filter(range: Range | null) {
    const root = this.book.file.edit(this.path);
    drop(kid(root, "x:autoFilter"));
    if (range) putIn(root, make(root, "x:autoFilter", { ref: nameOfRange(range) }), sheetOrder);
  }

  sort(range: Range, column: number, down: boolean, order?: number[]) {
    if (column < range.from.column || column > range.to.column) throw new Unreadable(`Column ${lettersOf(column)} is not in ${nameOfRange(range)}.`);
    this.unshare();
    const rows = Array.from({ length: (order ? range.to.row : Math.min(range.to.row, this.used?.to.row ?? 0)) - range.from.row + 1 }, (_, at) => range.from.row + at);
    type Kept = { style: string | null; type: string | null; content: Element[]; };
    const kept = rows.map(row => {
      const cells = new Map<number, Kept>();
      for (let each = range.from.column; each <= range.to.column; each++) { const element = this.find({ row, column: each }); if (element) cells.set(each, { style: element.getAttribute("s"), type: element.getAttribute("t"), content: kids(element) }); }
      const by = this.find({ row, column });
      return { row, cells, value: by ? this.value(by) : null };
    });
    const sorted = order ? order.length === rows.length && new Set(order).size === rows.length && order.every(from => kept[from]) ? order.map(from => kept[from]!) : [] : orderOf(kept.map(({ value }) => value), down).map(from => kept[from]!);
    // Somebody put in or took out a row in the meantime.
    if (!sorted.length) return;
    this.book.file.edit(this.path);
    sorted.forEach(({ row: from, cells }, at) => {
      const to = rows[at]!;
      for (let each = range.from.column; each <= range.to.column; each++) {
        const cell = cells.get(each);
        if (!cell && !this.find({ row: to, column: each })) continue;
        const element = this.at({ row: to, column: each });
        kids(element).forEach(drop);
        setAll(element, { s: cell?.style ?? undefined, t: cell?.type ?? undefined });
        for (const part of cell?.content ?? []) { if (isNamed(part, "x:f") && from !== to) setText(part, copied(part.textContent ?? "", to - from, 0)); element.appendChild(part); }
      }
    });
  }

  copy(range: Range, to: Range, source: Sheet, only?: "look" | "values") {
    const rows = Math.min(range.to.row, Math.max(range.from.row, source.lastKnown)) - range.from.row + 1, columns = Math.min(range.to.column, lastColumn) - range.from.column + 1;
    const one = to.from.row === to.to.row && to.from.column === to.to.column, wide = one ? columns : to.to.column - to.from.column + 1, high = one ? rows : to.to.row - to.from.row + 1;
    if (wide * high > 2_000_000) throw new Unreadable("That is too much to copy at once. Name the range to fill, such as \"B2:B500\".");
    if (only !== "look") source.unshare();
    const kept = new Map([...source.cells({ from: range.from, to: { row: range.from.row + rows - 1, column: range.from.column + columns - 1 } })].map(({ element, ...cell }) => [nameOf(cell), { value: source.read(cell), style: element.getAttribute("s") }]));
    for (let down = 0; down < high; down++) for (let right = 0; right < wide; right++) {
      const from = { row: range.from.row + down % rows, column: range.from.column + right % columns }, cell = { row: to.from.row + down, column: to.from.column + right }, { value = null, style = null } = kept.get(nameOf(from)) ?? {};
      if (only !== "look" && (value !== null || this.find(cell))) this.write(cell, typeof value === "string" ? value.startsWith("=") ? copiedTo(value, cell.row - from.row, cell.column - from.column) : asIs(value) : value);
      if (only !== "values" && (style !== null || this.find(cell))) setAll(this.at(cell), { s: style ?? undefined });
    }
    this.book.file.edit(this.path);
  }

  /** The part with the charts and pictures of this sheet. */
  #drawing() {
    const { file } = this.book, known = file.linkedAs(this.path, "drawing");
    if (known) return known;
    const path = file.free("xl/drawings/drawing", "xml");
    file.addPart(path, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>`, "application/vnd.openxmlformats-officedocument.drawing+xml");
    const root = file.edit(this.path);
    putIn(root, make(root, "x:drawing", { "r:id": file.link(this.path, "drawing", path) }), sheetOrder);
    return path;
  }
  #place(at: Cell, width: number, height: number, inside: (id: number) => string) {
    const path = this.#drawing(), root = this.book.file.edit(path);
    const id = Math.max(1, ...all(root, "xdr:cNvPr").map(each => Number(each.getAttribute("id")) || 0)) + 1;
    const made = parse(`<xdr:oneCellAnchor xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:from><xdr:col>${at.column - 1}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${at.row - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${Math.round(width * emu)}" cy="${Math.round(height * emu)}"/>${inside(id)}<xdr:clientData/></xdr:oneCellAnchor>`);
    root.appendChild(root.ownerDocument!.importNode(made.documentElement!, true));
  }

  #drawn(number: number) {
    const path = this.book.file.linkedAs(this.path, "drawing"), root = path ? this.book.file.edit(path) : undefined, anchor = root && kids(root)[number - 1];
    if (!path || !root || !anchor) throw new Unreadable(`There is no chart or picture ${number} in "${this.name}".`);
    return { path, root, anchor };
  }
  moveDrawing(number: number, at: Cell, { right = 0, down = 0, width, height }: { right?: number; down?: number; width?: number; height?: number }) {
    const { root, anchor } = this.#drawn(number), from = kid(anchor, "xdr:from"), to = kid(anchor, "xdr:to"), size = kid(anchor, "xdr:ext");
    if (!from) throw new Unreadable("This one has a fixed place on the sheet.");
    const place = (of: Element, name: string) => kid(of, name)!, put = (of: Element, name: string, value: number) => setText(place(of, name), String(Math.round(value)));
    const steps = { row: at.row - 1 - Number(place(from, "xdr:row").textContent), column: at.column - 1 - Number(place(from, "xdr:col").textContent) };
    put(from, "xdr:row", at.row - 1); put(from, "xdr:col", at.column - 1); put(from, "xdr:rowOff", down * emu); put(from, "xdr:colOff", right * emu);
    if (size) setAll(size, { ...width !== undefined && { cx: Math.round(width * emu) }, ...height !== undefined && { cy: Math.round(height * emu) } });
    else if (to && (width === undefined || height === undefined)) { put(to, "xdr:row", Number(place(to, "xdr:row").textContent) + steps.row); put(to, "xdr:col", Number(place(to, "xdr:col").textContent) + steps.column); }
    else if (to) {
      // From two corners to one corner and a size.
      const next = make(root, "xdr:oneCellAnchor");
      for (const each of kids(anchor)) next.appendChild(each === to ? make(root, "xdr:ext", { cx: Math.round(width! * emu), cy: Math.round(height! * emu) }) : each);
      insert(root, next, anchor); drop(anchor);
    }
  }
  dropDrawing(number: number) {
    const { path, anchor } = this.#drawn(number), { file } = this.book, charts = all(anchor, "c:chart").map(each => attribute(each, "r:id")!);
    for (const id of charts) { const chart = file.linked(path, id); file.unlink(path, id); if (chart) file.remove(chart); }
    drop(anchor);
  }

  /** A chart of cells. Their first row has the names of the series, and their first column the categories. */
  chart(chart: Omit<Chart, "rows">, range: Range, at: Cell, width = 14, height = 7.5) {
    const { file } = this.book, name = /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(this.name) && !rangeAt(this.name) ? this.name : `'${this.name.replaceAll("'", "''")}'`;
    const fixed = (from: Cell, to: Cell) => `${name}!$${lettersOf(from.column)}$${from.row}${from.row === to.row && from.column === to.column ? "" : `:$${lettersOf(to.column)}$${to.row}`}`;
    const { from, to } = range, down = { row: from.row + 1, column: from.column };
    if (to.row <= from.row || to.column <= from.column) throw new Unreadable("A chart needs a row with names, a column with categories, and numbers.");
    const rows = Array.from({ length: to.row - from.row + 1 }, (_, row) => Array.from({ length: to.column - from.column + 1 }, (_, column) => {
      const element = this.find({ row: from.row + row, column: from.column + column }), value = element ? this.value(element) : null;
      return row === 0 || column === 0 ? value === null ? "" : String(value) : typeof value === "number" ? value : null;
    }));
    const path = this.#drawing();
    const link = file.link(path, "chart", chartPart(file, "xl", { ...chart, rows }, { font: 900, framed: true, source: {
      categories: fixed(down, { row: to.row, column: from.column }),
      series: Array.from({ length: to.column - from.column }, (_, each) => { const column = from.column + each + 1; return { name: fixed({ row: from.row, column }, { row: from.row, column }), values: fixed({ row: from.row + 1, column }, { row: to.row, column }) }; }),
    } }));
    this.#place(at, width, height, id => `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id}" name="${escaped(chart.title ?? `Chart ${id}`)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${link}"/></a:graphicData></a:graphic></xdr:graphicFrame>`);
  }

  picture(picture: Picture, at: Cell, wanted?: number) {
    const { file } = this.book, size = sizeOfPicture(picture.data), width = wanted ?? Math.min(12, size.width * 9525 / emu), path = this.#drawing();
    const link = file.link(path, "image", file.addPicture("xl/media", picture)), height = width * size.height / size.width;
    this.#place(at, width, height, id => `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${id}" name="Picture ${id}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${link}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(width * emu)}" cy="${Math.round(height * emu)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>`);
  }
}

/** The places of these values when they are sorted. Empty ones come last, whichever way it goes. */
export function orderOf(values: Value[], down = false): number[] {
  const rank = (value: Value) => value === null || value === "" ? 3 : typeof value === "number" ? 0 : typeof value === "string" ? 1 : 2, words = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  return values.map((value, at) => ({ value, at })).sort(({ value: one }, { value: other }) => {
    const first = rank(one), second = rank(other);
    if (first === 3 || second === 3) return first - second;
    const order = first !== second ? first - second : typeof one === "string" ? words.compare(one, String(other)) : Number(one) - Number(other);
    return down ? -order : order;
  }).map(({ at }) => at);
}

const lastOf = (rows: Map<number, Element>) => { let last = 0; for (const each of rows.keys()) if (each > last) last = each; return [last]; };
const overlap = (a: Range, b: Range) => a.from.row <= b.to.row && b.from.row <= a.to.row && a.from.column <= b.to.column && b.from.column <= a.to.column;

/** Newer functions have a prefix in the file that nobody sees in Excel. */
const newer = /(?<![\p{L}\p{N}_.])(XLOOKUP|XMATCH|FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY|LET|LAMBDA|TEXTJOIN|CONCAT|IFS|SWITCH|MAXIFS|MINIFS|IFNA|TEXTSPLIT|TEXTBEFORE|TEXTAFTER|VSTACK|HSTACK|TAKE|DROP|CHOOSECOLS|CHOOSEROWS|STDEV\.S|STDEV\.P|VAR\.S|VAR\.P|PERCENTILE\.INC|QUARTILE\.INC|RANK\.EQ|DAYS|NUMBERVALUE)\(/gu;
const formulaFor = (formula: string) => formula.replace(/"(?:[^"]|"")*"|[^"]+/gu, part => part.startsWith('"') ? part : part.replace(newer, (_, name: string) => `_xlfn.${/^(?:FILTER|SORT)$/u.test(name) ? "_xlws." : ""}${name}(`));
/** The formula with the brackets that were left open at its end. Excel calls a file damaged when a formula breaks off. */
export function whole(formula: string): string {
  const parts = formula.trim().match(/"(?:[^"]|"")*"|'(?:[^']|'')*'|[^"']+|["']/gu) ?? [], outside = parts.map(part => /^["']./u.test(part) ? "_" : part).join("");
  const broken = (why: string) => new Unreadable(`"=${formula}" is not a whole formula: ${why}`);
  if (/["']/u.test(outside)) throw broken("a quotation mark is missing.");
  let open = 0;
  for (const sign of outside) if (sign === "(") open++; else if (sign === ")" && --open < 0) throw broken("it has a bracket too many.");
  const last = outside.trimEnd();
  if (/[-+*/^&=<>:,]$/u.test(last) || /(?<![\p{L}\p{N}_.])(?!(?:TODAY|NOW|RAND|PI|TRUE|FALSE|NA|ROW|COLUMN|SHEET|SHEETS)\()[\p{L}\p{N}_.]*\($/iu.test(last)) throw broken("something is missing at its end.");
  return parts.join("") + ")".repeat(open);
}
/** The formula as people know it. */
export const readable = (formula: string) => formula.replace(/_xlfn\.(?:_xlws\.)?/gu, "");

const builtIn: Record<string, number> = { General: 0, "0": 1, "0.00": 2, "#,##0": 3, "#,##0.00": 4, "0%": 9, "0.00%": 10, "0.00E+00": 11, "@": 49 };
const fontOrder = ["b", "i", "strike", "condense", "extend", "outline", "shadow", "u", "vertAlign", "sz", "color", "name", "family", "charset", "scheme"];

/** How cells look. A cell has the number of one look, and each look is in the file once. */
class Styles {
  #book: Workbook;
  #path: string;
  #made = new Map<string, number>();
  constructor(book: Workbook) {
    this.#book = book;
    const path = book.file.linkedAs(book.main, "styles");
    if (!path) throw new Unreadable("The part that says how cells look is missing.");
    this.#path = path;
  }
  get #root() { return this.#book.file.root(this.#path); }
  #looks = () => kid(this.#root, "x:cellXfs")!;
  #look = (number: number) => kids(this.#looks(), "x:xf")[number] ?? kids(this.#looks(), "x:xf")[0]!;
  isGeneral = (number: number) => (this.#look(number).getAttribute("numFmtId") ?? "0") === "0";
  #dates = new Map<number, boolean>();
  /** Whether a number in such a cell is a day or a time. What stands in quotes and brackets of its format is words and colors. */
  isDate(number: number) {
    const known = this.#dates.get(number) ?? this.#showsDate(number);
    this.#dates.set(number, known);
    return known;
  }
  #showsDate(number: number) {
    const id = Number(this.#look(number).getAttribute("numFmtId") ?? 0), holds = kid(this.#root, "x:numFmts");
    const code = holds && kids(holds).find(each => Number(each.getAttribute("numFmtId")) === id)?.getAttribute("formatCode");
    return code ? /[dmyhs]/iu.test(code.replace(/"[^"]*"|\\.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/giu, "").replace(/General/giu, "")) : id >= 14 && id <= 22 || id >= 27 && id <= 36 || id >= 45 && id <= 47 || id >= 50 && id <= 58;
  }
  isBold = (number: number) => { const bold = kid(kids(kid(this.#root, "x:fonts")!)[Number(this.#look(number).getAttribute("fontId") ?? 0)], "x:b"); return bold !== undefined && bold.getAttribute("val") !== "0"; };

  /** What decides how high a row has to be. */
  letters(number: number) {
    const known = this.#letters.get(number);
    if (known) return known;
    const look = this.#look(number), size = Number(kid(kids(kid(this.#root, "x:fonts")!)[Number(look.getAttribute("fontId") ?? 0)], "x:sz")?.getAttribute("val") ?? 11);
    const made = { size, wrap: /^(?:1|true)$/u.test(kid(look, "x:alignment")?.getAttribute("wrapText") ?? ""), bold: this.isBold(number) };
    this.#letters.set(number, made);
    return made;
  }
  #letters = new Map<number, { size: number; wrap: boolean; bold: boolean }>();

  /** The number of a look that is like another one, with some of it changed. */
  with(number: number, format: CellFormat, sides?: Partial<Record<"top" | "bottom" | "left" | "right", boolean>>): number {
    const key = JSON.stringify([number, format, sides]);
    const known = this.#made.get(key);
    if (known !== undefined) return known;
    const root = this.#book.file.edit(this.#path), looks = this.#looks(), look = this.#look(number).cloneNode(true) as Element;
    const put = (list: string, what: Element) => { const holds = kid(root, list)!; holds.appendChild(what); const count = kids(holds).length; setAll(holds, { count }); return count - 1; };
    const { bold, italic, underline, strike, color, fill, size, font, align, vertical, wrap, number: code, border } = format;
    if ([bold, italic, underline, strike, color, size, font].some(each => each !== undefined)) {
      const own = kids(kid(root, "x:fonts")!)[Number(look.getAttribute("fontId") ?? 0)]!.cloneNode(true) as Element;
      const set = (name: string, on: boolean | undefined) => { if (on === true) putIn(own, make(root, name), fontOrder); else if (on === false) drop(kid(own, name)); };
      set("x:b", bold); set("x:i", italic); set("x:strike", strike); set("x:u", underline);
      if (size !== undefined) putIn(own, make(root, "x:sz", { val: size }), fontOrder);
      if (color !== undefined) putIn(own, make(root, "x:color", { rgb: `FF${hex(color)}` }), fontOrder);
      if (font !== undefined) { drop(kid(own, "x:scheme")); putIn(own, make(root, "x:name", { val: font }), fontOrder); }
      setAll(look, { fontId: put("x:fonts", own), applyFont: 1 });
    }
    if (fill !== undefined) setAll(look, { fillId: fill === "none" ? 0 : put("x:fills", make(root, "x:fill", {}, make(root, "x:patternFill", { patternType: "solid" }, make(root, "x:fgColor", { rgb: `FF${hex(fill)}` }), make(root, "x:bgColor", { indexed: 64 })))), applyFill: 1 });
    if (border !== undefined) {
      const own = kids(kid(root, "x:borders")!)[Number(look.getAttribute("borderId") ?? 0)]!.cloneNode(true) as Element;
      for (const side of ["left", "right", "top", "bottom"] as const) {
        const on = border === "all" || border === side || sides?.[side];
        if (on || border === "none") putIn(own, make(root, `x:${side}`, on ? { style: "thin" } : {}, on && make(root, "x:color", { rgb: "FFD4D4D8" })), ["left", "right", "top", "bottom", "diagonal"]);
      }
      setAll(look, { borderId: put("x:borders", own), applyBorder: 1 });
    }
    if (code !== undefined) setAll(look, { numFmtId: this.#code(root, code), applyNumberFormat: 1 });
    if (align !== undefined || vertical !== undefined || wrap !== undefined) {
      const own = kid(look, "x:alignment") ?? insert(look, make(root, "x:alignment"), look.firstChild);
      setAll(own, { ...align && { horizontal: align }, ...vertical && { vertical: vertical === "middle" ? "center" : vertical }, ...wrap !== undefined && { wrapText: wrap ? 1 : 0 } });
      setAll(look, { applyAlignment: 1 });
    }
    looks.appendChild(look);
    const made = kids(looks, "x:xf").length - 1;
    setAll(looks, { count: made + 1 });
    this.#made.set(key, made);
    return made;
  }

  #code(root: Element, code: string) {
    if (builtIn[code] !== undefined) return builtIn[code];
    const holds = kid(root, "x:numFmts") ?? putIn(root, make(root, "x:numFmts"), ["numFmts", "fonts"]);
    const known = kids(holds).find(each => each.getAttribute("formatCode") === code);
    if (known) return Number(known.getAttribute("numFmtId"));
    const id = Math.max(163, ...kids(holds).map(each => Number(each.getAttribute("numFmtId")))) + 1;
    add(holds, "x:numFmt", { numFmtId: id, formatCode: code });
    setAll(holds, { count: kids(holds).length });
    return id;
  }
}

/** Makes the changes, one after the other. `calculate` in `calculate.ts` works out the formulas after that. */
export function changeSheet(bytes: Uint8Array, changes: SheetChange[], findPicture?: (name: string) => Picture): Uint8Array {
  const book = new Workbook(bytes);
  applyTo(book, changes, findPicture);
  return book.save();
}

function applyTo(book: Workbook, changes: SheetChange[], findPicture?: (name: string) => Picture) {
  const cell = (name: string) => { const found = cellAt(name); if (!found) throw new Unreadable(`"${name}" is not a cell. Write it as "B2".`); return found; };
  const range = (name: string) => { const found = rangeAt(name); if (!found) throw new Unreadable(`"${name}" is not a range of cells. Write it as "A1:C5".`); return found; };
  const column = (name: string) => { if (!/^[A-Z]{1,3}$/iu.test(name)) throw new Unreadable(`"${name}" is not a column. Write it as "B".`); return range(name).from.column; };
  const line = (at: number | string, axis: Shift["axis"]) => { const place = axis === "row" ? Number(at) : typeof at === "number" ? at : column(at); if (!Number.isInteger(place) || place < 1) throw new Unreadable(`"${at}" is not a ${axis}.`); return place; };
  for (const change of changes) {
    if ("addSheet" in change) { book.addSheet(change.addSheet); continue; }
    const sheet = book.sheet(change.sheet);
    const shift = (axis: Shift["axis"], { at, count = 1 }: Axis, sign: 1 | -1) => sheet.shift({ axis, at: line(at, axis), count: sign * Math.max(1, Math.round(count)) });
    if ("set" in change) for (const [name, value] of Object.entries(change.set)) { const { from, to } = range(name); for (let row = from.row; row <= Math.min(to.row, lastRow); row++) for (let each = from.column; each <= to.column; each++) sheet.write({ row, column: each }, typeof value === "string" && value.startsWith("=") ? copiedTo(value, row - from.row, each - from.column) : value); }
    else if ("rows" in change) { const { row, column } = cell(change.at ?? "A1"); change.rows.forEach((values, down) => values.forEach((value, right) => sheet.write({ row: row + down, column: column + right }, value))); }
    else if ("clear" in change) { for (const { element: _, ...each } of [...sheet.cells(range(change.clear))]) sheet.write(each, null); }
    else if ("format" in change) { const { format, sheet: _, ...look } = change; for (const each of format.split(",")) sheet.format(range(each), look); }
    else if ("widths" in change) { for (const [name, width] of Object.entries(change.widths)) { const { from, to } = range(name); for (let each = from.column; each <= to.column; each++) if (width === "fit") sheet.fit(each); else sheet.setWidth(each, width); } }
    else if ("heights" in change) for (const [name, height] of Object.entries(change.heights)) { const { from, to } = range(name); if (height === "fit") sheet.fitRows({ from, to }); else for (let each = from.row; each <= to.row; each++) setAll(sheet.row(each), { ht: height, customHeight: 1 }); book.file.edit(sheet.path); }
    else if ("hide" in change) sheet.hide(range(change.hide), true);
    else if ("show" in change) sheet.hide(range(change.show), false);
    else if ("insertRows" in change) shift("row", change.insertRows, 1);
    else if ("deleteRows" in change) shift("row", change.deleteRows, -1);
    else if ("insertColumns" in change) shift("column", change.insertColumns, 1);
    else if ("deleteColumns" in change) shift("column", change.deleteColumns, -1);
    else if ("merge" in change) sheet.merge(range(change.merge));
    else if ("unmerge" in change) sheet.unmerge(range(change.unmerge));
    else if ("freeze" in change) sheet.freeze(change.freeze === null ? null : cell(change.freeze));
    else if ("filter" in change) sheet.filter(change.filter === null ? null : range(change.filter));
    else if ("sort" in change) sheet.sort(range(change.sort), column(change.by), change.down ?? false, change.order);
    else if ("chart" in change) { const data = range(change.data); sheet.chart(change.chart, data, change.at ? cell(change.at) : { row: 2, column: (sheet.used?.to.column ?? 1) + 2 }, change.width, change.height); }
    else if ("picture" in change) { if (!findPicture) throw new Unreadable("There is no picture to put in."); sheet.picture(findPicture(change.picture), cell(change.at), change.width); }
    else if ("copy" in change) { const to = range(change.to); sheet.copy(range(change.copy), to, change.from === undefined ? sheet : book.sheet(change.from), change.only); }
    else if ("moveDrawing" in change) sheet.moveDrawing(change.moveDrawing, cell(change.at), change);
    else if ("dropDrawing" in change) sheet.dropDrawing(change.dropDrawing);
    else if ("rename" in change) book.rename(sheet, change.rename);
    else if ("remove" in change) book.remove(sheet);
  }
}
/** Bigger words and words on several lines make their row higher, as in Excel. */
export const withHeights = (changes: SheetChange[]): SheetChange[] => changes.flatMap(change => {
  const rows = "widths" in change ? `1:${lastRow}` : "format" in change && (change.size !== undefined || change.wrap !== undefined) ? change.format : undefined;
  return rows === undefined ? [change] : [change, { sheet: change.sheet, heights: Object.fromEntries(rows.split(",").flatMap(each => { const range = rangeAt(each.trim()); return range ? [[`${range.from.row}:${range.to.row}`, "fit" as const]] : []; })) }];
});
/** How many lines the words take in a place for `wide` letters. */
function linesOf(text: string, wide: number) {
  let lines = 1, used = 0;
  for (const word of text.split(" ")) {
    const long = [...word].reduce((sum, letter) => sum + (letter > "\u2E7F" ? 2 : 1), 0);
    if (used && used + 1 + long > wide) { lines++; used = 0; }
    used += (used ? 1 : 0) + long;
    if (used > wide) { lines += Math.ceil(used / wide) - 1; used %= wide; }
  }
  return lines;
}
/** A text that would mean something else if somebody typed it. */
export const asIs = (text: string) => /^(?:=.|\d{4}-\d\d-\d\d)/u.test(text) ? `'${text}` : text;
export const copiedTo = (formula: string, rows: number, columns: number) => rows || columns ? `=${copied(formula.slice(1), rows, columns)}` : formula;

export type NewSheet = { name?: string; rows: Value[][]; plain?: boolean };
/** A new workbook. The first row of a sheet is its head, unless the sheet is `plain`. */
export function makeWorkbook(sheets: NewSheet[], changes: SheetChange[] = []): Uint8Array {
  const book = new Workbook(blankWorkbook(sheets[0]?.name ?? "Sheet1"));
  sheets.forEach(({ name, rows, plain }, at) => {
    const sheet = at === 0 ? book.sheet() : book.addSheet(name ?? `Sheet${at + 1}`);
    rows.forEach((values, row) => values.forEach((value, column) => { if (value !== null) sheet.write({ row: row + 1, column: column + 1 }, value); }));
    const wide = Math.max(0, ...rows.map(row => row.length));
    // A line above the table, such as its title, is no head.
    if (!plain && rows.length > 1 && wide && rows[0]!.every(each => each === null || typeof each === "string") && rows[0]!.filter(Boolean).length >= Math.max(1, wide - 1)) {
      sheet.format({ from: { row: 1, column: 1 }, to: { row: 1, column: wide } }, { bold: true, fill: "#F4F4F3", border: "bottom" });
      // The name of a column of numbers stands above them.
      for (let column = 1; column <= wide; column++) if (typeof rows[1]![column - 1] === "number" || String(rows[1]![column - 1] ?? "").startsWith("=")) sheet.format({ from: { row: 1, column }, to: { row: 1, column } }, { align: "right" });
      sheet.freeze({ row: 2, column: 1 });
    }
    // Words that stand alone in their row can go on over the empty cells beside them.
    for (let column = 1; column <= wide; column++) sheet.fit(column, row => rows[row - 1]!.filter(each => each !== null && each !== "").length > 1 || wide === 1);
  });
  applyTo(book, changes);
  return book.save();
}
