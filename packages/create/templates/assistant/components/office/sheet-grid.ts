import type { XlsxCellAddress, XlsxCellRange, XlsxCellStyleInput, XlsxDrawingLayout, XlsxImageRect, XlsxSheetData, XlsxViewerController } from "@extend-ai/react-xlsx";
import { anyId } from "@/lib/line";
import type { Editable } from "@/lib/live/session";
import { begins, changedSheet, isOfCells, isSame, mergeSheets, placesOf, writeSheetFile, type SheetOp, type SheetState } from "@/lib/live/sheet";
import type { Chart } from "@/lib/office/chart";
import { goesOn } from "@/lib/office/fill";
import { hex, type Picture } from "@/lib/office/package";
import { copied, lastColumn, lastRow, lettersOf, nameOf, nameOfRange, rangeAt, type Cell, type Range } from "@/lib/office/references";
import { understood } from "@/lib/office/typed";
import { orderOf, asIs, copiedTo, withHeights, type CellFormat, type SheetChange, type Value } from "@/lib/office/sheet";

type Book = NonNullable<XlsxViewerController["workbook"]>;
type Page = ReturnType<Book["getSheet"]>;
/** The grid counts from 0, and everything else from 1. */
export const cellOf = ({ row, col }: XlsxCellAddress): Cell => ({ row: row + 1, column: col + 1 });
export const rangeOf = ({ start, end }: XlsxCellRange): Range => ({ from: { row: Math.min(start.row, end.row) + 1, column: Math.min(start.col, end.col) + 1 }, to: { row: Math.max(start.row, end.row) + 1, column: Math.max(start.col, end.col) + 1 } });
export const inGrid = ({ from, to }: Range): XlsxCellRange => ({ start: { row: from.row - 1, col: from.column - 1 }, end: { row: to.row - 1, col: to.column - 1 } });
const sizeOf = ({ from, to }: Range) => (to.row - from.row + 1) * (to.column - from.column + 1);
const isWhole = ({ to }: Range) => to.row === lastRow || to.column === lastColumn;
/** Changes of more cells than this go through the file, which is faster. */
const many = 20_000;
/** Pixels of the screen in a centimeter. */
const perCentimeter = 360_000 / 9525;
const structuredType = "application/x-react-xlsx-range+json";
/** The name of whole rows or columns, such as "2:4" or "B:C". */
export const linesOf = (axis: "row" | "column", from: number, to: number) => axis === "row" ? `${from}:${to}` : `${lettersOf(from)}:${lettersOf(to)}`;

type Copied = { data: NonNullable<ReturnType<XlsxViewerController["getClipboardData"]>>; sheet: string; range: Range; rows: Value[][]; merges: Range[]; cut: boolean };
type Doing = { shown?: boolean; picture?: Picture; go?: string; select?: Range };

/**
 * Connects the grid with a workbook that others change too. What the person does goes into the workbook as a list of
 * changes. What comes from others is put into the cells of the grid, or the grid takes the whole workbook again.
 */
export class SheetGrid {
  readonly file: ArrayBuffer;
  readonly #open: Editable<SheetState>;
  readonly #mayChange: boolean;
  readonly #tell: (problem: string | undefined) => void;
  readonly #name = anyId();
  #controller!: XlsxViewerController;
  #book?: Book;
  /** What the grid shows. Something that came in since then is not in it. */
  #shown: SheetState;
  /** The workbook that the grid took last, to look up what a cell was. */
  #base: { ops: readonly SheetOp[]; snapshot?: Uint8Array; book?: Book };
  #taking?: { state: SheetState; stop: AbortController; go?: string; select?: Range };
  #next: { go?: string; select?: Range } = {};
  #isHeld: () => boolean = () => false;
  #number = 0;
  #copied?: Copied;
  #retry?: ReturnType<typeof setTimeout>;

  constructor(open: Editable<SheetState>, mayChange: boolean, tell: (problem: string | undefined) => void) {
    this.#open = open;
    this.#mayChange = mayChange;
    this.#tell = tell;
    this.#shown = open.state;
    this.#base = { ops: open.state.ops };
    this.file = writeSheetFile(open.state).slice().buffer as ArrayBuffer;
  }

  /** While the person writes in a cell or pulls something, the grid stays as it is. */
  listen(box: HTMLElement) {
    let down = false;
    this.#isHeld = () => down || document.activeElement instanceof HTMLTextAreaElement && box.querySelector("[role=grid]")?.contains(document.activeElement) === true;
    const press = () => { down = true; }, release = () => { if (down) { down = false; soon(); } }, soon = () => void setTimeout(() => this.show());
    const begin = () => { if (this.#isHeld()) this.#taking?.stop.abort(); };
    box.addEventListener("pointerdown", press, true); box.addEventListener("focusin", begin); box.addEventListener("focusout", soon);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, release, true);
    const end = this.#open.onChange(() => this.show());
    return () => {
      end(); clearTimeout(this.#retry); this.#taking?.stop.abort();
      box.removeEventListener("pointerdown", press, true); box.removeEventListener("focusin", begin); box.removeEventListener("focusout", soon);
      for (const name of ["pointerup", "pointercancel"]) window.removeEventListener(name, release, true);
    };
  }

  /** After each time that the grid was drawn. */
  use(controller: XlsxViewerController) {
    this.#controller = controller;
    const { workbook } = controller;
    if (!workbook || workbook === this.#book) return;
    this.#book = workbook;
    const taken = this.#taking;
    this.#taking = undefined;
    if (taken) this.#shown = taken.state;
    if (taken || this.#shown.ops.length) controller.recalculate();
    this.#base = { ops: this.#shown.ops, snapshot: (workbook as unknown as { exportSnapshot(): Uint8Array }).exportSnapshot() };
    if (taken?.select) { controller.selectRange(inGrid(taken.select)); if (taken.go) controller.revealRange(inGrid(taken.select)); }
    this.show();
  }

  get sheet() { return this.#controller.activeSheet?.name ?? ""; }
  get page(): Page | undefined { return this.#pageOf(this.sheet); }
  #pageOf(name: string | undefined) { return name !== undefined && this.#book?.sheetNames.includes(name) ? this.#book.getSheetByName(name) as Page : undefined; }
  get selection(): Range | undefined { const { selection, activeCell } = this.#controller; return selection ? rangeOf(selection) : activeCell ? { from: cellOf(activeCell), to: cellOf(activeCell) } : undefined; }
  get selections(): Range[] { const { selectionRanges } = this.#controller; return selectionRanges.length ? selectionRanges.map(rangeOf) : this.selection ? [this.selection] : []; }
  get used(): Range | undefined { const used = this.page && usedOf(this.page); return used ? { from: { row: used[0] + 1, column: used[1] + 1 }, to: { row: used[2] + 1, column: used[3] + 1 } } : undefined; }

  // What the person does

  /** Does this, and says whether it could be done. `shown` when the grid did it already. */
  do(changes: SheetChange[], { shown = false, picture, ...next }: Doing = {}): boolean {
    if (!this.#mayChange || !changes.length) return false;
    const before = this.#shown, name = `${this.#name}.${++this.#number}`;
    let mine: SheetState;
    if (shown || changes.every(isDirect)) mine = { file: before.file, ops: [...before.ops, ...changes.map((change, at) => ({ id: `${name}.${at}`, change }))] };
    else try { mine = changedSheet(before, changes, name, () => picture!); } catch (error) { this.#tell((error as Error).message); return false; }
    this.#tell(undefined);
    const now = mergeSheets(before, mine, this.#open.state);
    if (shown) this.#shown = mine;
    this.#next = next;
    this.#open.change(now);
    this.show();
    return true;
  }
  /** With the sheet that is open. */
  here(changes: SheetChange[], doing?: Doing) { const { sheet } = this; return this.do(changes.map(change => ({ sheet, ...change })), doing); }
  format(look: CellFormat) { const names = this.selections.map(nameOfRange); return names.length > 0 && this.here(withHeights([{ format: names.join(","), ...look }])); }

  read(cell: Cell, page = this.page): Value {
    if (!page) return null;
    const formula = page.getFormulaAt(cell.row - 1, cell.column - 1);
    if (formula) return `=${formula.replace(/^=/u, "")}`;
    const value: unknown = page.getCellAt(cell.row - 1, cell.column - 1).toJs();
    return value === null || value === undefined || value === "" ? null : typeof value === "number" || typeof value === "boolean" ? value : asIs(String(value));
  }
  look(cell: Cell, page = this.page) { return (page?.getCellStyleAt(cell.row - 1, cell.column - 1) ?? undefined) as Look | undefined; }
  #code = (cell: Cell, page = this.page) => this.look(cell, page)?.numberFormat?.formatString ?? "General";
  /** Puts what somebody typed or pasted into these cells. */
  enter(cells: { cell: Cell; text: string }[], doing?: Doing) {
    const { page, sheet } = this, set: Record<string, Value> = {}, codes = new Map<string, string[]>();
    if (!page) return false;
    try { for (const { cell, text } of cells) {
      const { value, number } = understood(text, { code: this.#code(cell, page), monthFirst, from1904: page.date1904 });
      if (value !== this.read(cell, page)) set[nameOf(cell)] = value;
      if (number) codes.set(number, [...codes.get(number) ?? [], nameOf(cell)]);
    } } catch (error) { this.#tell((error as Error).message); return false; }
    return this.do([...Object.keys(set).length ? [{ sheet, set }] : [], ...[...codes].map(([number, names]) => ({ sheet, format: names.join(","), number }))], doing);
  }
  type(cell: Cell, text: string) { this.enter([{ cell, text }]); }

  /** What the grid calls, so that each of these becomes a change of the workbook. */
  wrap(controller: XlsxViewerController, canUndo: boolean, canRedo: boolean): XlsxViewerController {
    const { activeSheet } = controller;
    controller = { ...controller, activeSheet: activeSheet && withPlain(activeSheet) };
    this.#controller = controller;
    if (!this.#mayChange) return { ...controller, readOnly: true, canUndo: false, canRedo: false, undo() {}, redo() {}, copySelectionToClipboard: () => this.copy(), getClipboardData: options => this.#data(controller, options) };
    const cell = (address: XlsxCellAddress) => cellOf(address), active = () => controller.activeCell && cellOf(controller.activeCell);
    const at = (write: (address: XlsxCellAddress) => void) => { if (controller.activeCell) write(controller.activeCell); };
    const lines = (axis: "row" | "column", change: "hide" | "show") => (start?: number, end?: number) => {
      const { selection } = this;
      if (selection) this.here([{ [change]: linesOf(axis, start === undefined ? selection.from[axis] : start + 1, end === undefined ? start === undefined ? selection.to[axis] : start + 1 : end + 1) } as SheetChange]);
    };
    const size = (axis: "row" | "column", write: () => void, lines: number | readonly number[]) => {
      write();
      const { page } = this;
      if (!page) return;
      const sizes = Object.fromEntries([lines].flat().map(line => [linesOf(axis, line + 1, line + 1), (axis === "row" ? page.getRowHeight(line) : page.getColumnWidth(line)) ?? 0]));
      this.here([axis === "row" ? { heights: sizes } : { widths: sizes }], { shown: true });
    };
    const place = (kind: "chart" | "image") => (id: string, rect: XlsxImageRect, layout?: XlsxDrawingLayout) => {
      const number = this.numberOf(id);
      if (kind === "chart") controller.setChartRect(id, rect, layout); else controller.setImageRect(id, rect, layout);
      if (number && layout) this.here([{ moveDrawing: number, ...placeIn(rect, layout) }], { shown: true });
    };
    const nothing = () => {}, no = () => false;
    return {
      ...controller, canUndo, canRedo, readOnly: false,
      undo: () => void this.#open.undo(), redo: () => void this.#open.redo(),
      getActiveWorksheet: () => { const page = controller.getActiveWorksheet(); return page && this.#asTyped(page as Page) as typeof page; },
      setCellValue: (address, value) => this.type(cell(address), value), setCellFormula: (address, formula) => this.type(cell(address), formula),
      setSelectedCellValue: value => at(address => this.type(cell(address), value)), setSelectedCellFormula: value => at(address => this.type(cell(address), value)), setSelectedFormula: value => { at(address => this.type(cell(address), value)); return true; },
      applyCellEdits: (_, edits) => { this.enter(edits.flatMap(each => "text" in each ? [{ cell: cell(each.cell), text: each.text }] : [])); },
      clearSelectedCells: () => this.clear(), fillSelection: range => this.fill(rangeOf(range)),
      copySelectionToClipboard: () => this.copy(), getClipboardData: options => this.#data(controller, options),
      pasteFromClipboard: data => this.paste(data), pasteText: text => this.#pasteText(text), pasteStructuredClipboardData: () => false, pasteDrawingFromClipboard: async () => false,
      resizeColumn: (index, width) => size("column", () => controller.resizeColumn(index, width), index), resizeRow: (index, height) => size("row", () => controller.resizeRow(index, height), index),
      mergeSelection: mode => this.merge(mode), unmergeSelection: () => { if (this.selection) this.here([{ unmerge: nameOfRange(this.selection) }]); },
      hideRows: lines("row", "hide"), unhideRows: lines("row", "show"), hideColumns: lines("column", "hide"), unhideColumns: lines("column", "show"),
      freezePanes: address => { const from = address ? cell(address) : active(); if (from) this.here([{ freeze: nameOf(from) }]); }, unfreezePanes: () => { this.here([{ freeze: null }]); },
      addSheet: () => this.addSheet(), removeActiveSheet: () => { this.here([{ remove: true }]); },
      sortTable: (name, column, direction) => {
        const table = controller.tables.find(each => each.name === name);
        if (table) this.here([{ sort: nameOfRange(rangeOf({ start: { row: table.start.row + table.headerRowCount, col: table.start.col }, end: { row: table.end.row - table.totalsRowCount, col: table.end.col } })), by: lettersOf(table.start.col + column + 1), down: direction === "descending" }]);
      },
      setChartRect: place("chart"), setImageRect: place("image"),
      // Pebble has no place for these in its list of changes.
      setCellStyle: nothing, setCellStyles: nothing, setRangeStyle: nothing, updateFormControl: no, removeFormControl: no, updateChart: nothing, changeChartType: async () => false, arrangeDrawing: async () => false,
      moveChartBy: nothing, moveImageBy: nothing, resizeChartBy: nothing, resizeImageBy: nothing, setChartSeriesFormula: no, refreshPivotTable: nothing as never, showPivotDetails: nothing as never,
    };
  }
  /** The page as the grid asks it when somebody goes on writing in a cell. It gives a day as a day, and 12% as 12%. */
  #asTyped(page: Page): Page {
    return new Proxy(page, { get: (target, name) => {
      if (name === "getCellAt") return (row: number, col: number) => {
        const value = target.getCellAt(row, col), cell = cellOf({ row, col });
        if (!value.is_number || !/[%dyh]/iu.test(bare(this.#code(cell, target)))) return value;
        value.free();
        const text = this.typedText(cell);
        return { is_empty: false, is_number: false, is_text: false, toString: () => text, free() {} };
      };
      const it: unknown = Reflect.get(target, name, target);
      return typeof it === "function" ? it.bind(target) as unknown : it;
    } });
  }
  /** The place of a chart or picture among the others of its sheet. */
  numberOf(id: string) {
    const found = this.#controller.charts.find(each => each.id === id) ?? this.#controller.images.find(each => each.id === id);
    return found && Math.floor(found.zIndex);
  }
  get hasDrawing() { return (this.#controller.selectedChartId ?? this.#controller.selectedImageId) !== null; }
  dropDrawing(id = this.#controller.selectedChartId ?? this.#controller.selectedImageId ?? undefined) {
    const number = id ? this.numberOf(id) : undefined;
    return number !== undefined && this.here([{ dropDrawing: number }]);
  }

  redo() { this.#open.redo(); }

  select(range: Range, shows = false) { this.#controller.selectRange(inGrid(range)); if (shows) this.#controller.revealRange(inGrid(range)); }
  /** To a cell or range that somebody wrote, also in another sheet. */
  go(text: string) {
    const [, quoted, plain, rest = text] = /^(?:'((?:[^']|'')+)'|([^'!]+))!(.+)$/u.exec(text.trim()) ?? [], name = quoted?.replaceAll("''", "'") ?? plain, range = rangeAt(rest);
    const at = name === undefined ? -1 : this.#controller.sheets.findIndex(each => each.name.toLowerCase() === name.toLowerCase());
    if (!range || name !== undefined && at < 0) return;
    if (at >= 0) this.#controller.setActiveSheetIndex(at);
    this.select(range, true);
  }
  /** What somebody would type to get this cell. */
  typedText(cell: Cell) {
    const { page } = this, value = this.read(cell);
    if (!page || value === null) return "";
    if (typeof value === "string") return value.startsWith("=") ? value : value.replace(/^'(?==|\d{4}-)/u, "");
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    const code = bare(this.#code(cell));
    return /[dyh]/iu.test(code) ? page.getFormattedValueAt(cell.row - 1, cell.column - 1) : code.includes("%") ? `${Number((value * 100).toPrecision(14))}%` : String(value);
  }
  find(text: string): Cell[] {
    const { page, used } = this, wanted = text.toLowerCase();
    return page && used ? cellsIn(used).filter(({ row, column }) => page.getFormattedValueAt(row - 1, column - 1).toLowerCase().includes(wanted)).slice(0, 5000) : [];
  }
  /** What the numbers that are marked come to. */
  sums(): [string, string][] | undefined {
    const { page, selections } = this, ranges = page ? selections.map(range => this.#known(range, page)) : [], count = ranges.reduce((sum, range) => sum + Math.max(0, sizeOf(range)), 0);
    if (!page || count < 2 || count > 200_000) return;
    const cells = ranges.flatMap(cellsIn), values = cells.map(({ row, column }) => page.getCalculatedValueAt(row - 1, column - 1).toJs() as unknown).filter(value => typeof value === "number");
    if (values.length < 2) return;
    const sum = values.reduce((all, each) => all + each, 0), first = cells.find(({ row, column }) => typeof page.getCalculatedValueAt(row - 1, column - 1).toJs() === "number")!;
    const isPercent = this.#code(first).includes("%"), shown = (value: number) => isPercent ? value.toLocaleString("en", { style: "percent", maximumFractionDigits: 2 }) : value.toLocaleString("en", { maximumFractionDigits: 2 });
    return [["Average", shown(sum / values.length)], ["Count", String(values.length)], ["Sum", shown(sum)]];
  }

  /** The cells with something in them around this one, up to an empty row and an empty column. */
  #around(cell: Cell): Range {
    const { page, used } = this, has = (row: number, column: number) => this.read({ row, column }, page) !== null;
    const range = { from: { ...cell }, to: { ...cell } };
    if (!used) return range;
    const line = (axis: "row" | "column", at: number) => { const other = axis === "row" ? "column" : "row"; for (let each = Math.max(1, range.from[other] - 1); each <= range.to[other] + 1; each++) if (axis === "row" ? has(at, each) : has(each, at)) return true; return false; };
    for (let grew = true; grew;) {
      grew = false;
      for (const axis of ["row", "column"] as const) {
        while (range.from[axis] > 1 && line(axis, range.from[axis] - 1)) { range.from[axis]--; grew = true; }
        while (range.to[axis] < used.to[axis] && line(axis, range.to[axis] + 1)) { range.to[axis]++; grew = true; }
      }
    }
    return range;
  }
  /** Sorts the marked rows, or the table around the cell by its column. The names on top stay there. */
  sort(down: boolean) {
    const { selection, used } = this, active = this.#controller.activeCell;
    if (!selection || !used || !active) return;
    const alone = sizeOf(selection) === 1 || selection.to.row === lastRow, range = alone ? this.#around(cellOf(active)) : this.page ? this.#known(selection, this.page) : selection, by = cellOf(active).column;
    const row = (at: number) => Array.from({ length: range.to.column - range.from.column + 1 }, (_, column) => this.read({ row: at, column: range.from.column + column }));
    const names = row(range.from.row).every(value => value === null || typeof value === "string" && !value.startsWith("=")), below = row(range.from.row + 1).some(value => typeof value === "number" || typeof value === "string" && value.startsWith("="));
    const isBold = this.look(range.from)?.font?.bold === true, from = alone && names && (below || isBold) ? { ...range.from, row: range.from.row + 1 } : range.from;
    // A row with the sums of what is above it stays where it is.
    const last = this.read({ row: range.to.row, column: by }), to = { ...range.to };
    if (alone && typeof last === "string" && new RegExp(`^=[A-Z.]+\\((?:\\d+,)?\\$?${lettersOf(by)}\\$?${from.row}:`, "u").test(last)) to.row--;
    if (to.row <= from.row) return;
    // The numbers of formulas are worked out here, so the order comes from here too.
    const values = Array.from({ length: to.row - from.row + 1 }, (_, at) => this.#shownValue({ row: from.row + at, column: by }));
    this.here([{ sort: nameOfRange({ from, to }), by: lettersOf(by), down, order: orderOf(values, down) }]);
  }
  /** A formula for the numbers above or before the cell, or below the marked ones. */
  sum(name: string) {
    const { selection, page } = this;
    if (!selection || !page) return;
    if (sizeOf(selection) > 1) {
      const known = this.#known(selection, page), row = known.to.row + 1, set: Record<string, Value> = {};
      if (known.from.row === known.to.row) set[nameOf({ row: known.to.row, column: known.to.column + 1 })] = `=${name}(${nameOfRange(known)})`;
      else for (let { column } = known.from; column <= known.to.column; column++) set[nameOf({ row, column })] = `=${name}(${nameOfRange({ from: { row: known.from.row, column }, to: { row: known.to.row, column } })})`;
      return this.here([{ set }]);
    }
    const { from: cell } = selection, isNumber = (row: number, column: number) => row > 0 && column > 0 && typeof this.#shownValue({ row, column }) === "number";
    let { row, column } = cell, last = row - 1;
    // The nearest numbers count, also with an empty row between them and the cell.
    while (last > 1 && !isNumber(last, cell.column) && !isNumber(cell.row, column - 1)) last--;
    row = last + 1;
    while (isNumber(row - 1, cell.column)) row--;
    if (row > last) while (isNumber(cell.row, column - 1)) column--;
    const range = row <= last ? { from: { row, column: cell.column }, to: { row: last, column: cell.column } } : column < cell.column ? { from: { row: cell.row, column }, to: { row: cell.row, column: cell.column - 1 } } : undefined;
    if (range) this.here([{ set: { [nameOf(cell)]: `=${name}(${nameOfRange(range)})` } }]);
    else this.#tell("There are no numbers above or before this cell.");
  }
  chart(kind: Chart["kind"]) {
    const { selection, page } = this;
    if (!selection || !page) return;
    const range = sizeOf(selection) === 1 ? this.#around(selection.from) : this.#known(selection, page);
    const at = this.#free(range);
    this.here([{ chart: { kind }, data: nameOfRange(range), at: nameOf(at) }]);
    this.select({ from: at, to: at }, true);
  }
  /** Where a chart about these cells covers nothing. */
  #free(range: Range): Cell {
    const { used, page } = this, controller = this.#controller, end = used?.to ?? range.to;
    const drawn = [...controller.charts, ...controller.images].flatMap(({ anchor }) => {
      if (!("from" in anchor)) return [];
      const from = { row: anchor.from.row + 1, column: anchor.from.col + 1 };
      return [{ from, to: "to" in anchor ? { row: anchor.to.row + 1, column: anchor.to.col + 1 } : { row: from.row + Math.ceil(anchor.sizeEmu.cy / 9525 / 20), column: from.column + Math.ceil(anchor.sizeEmu.cx / 9525 / 64) } }];
    });
    const isFree = ({ row, column }: Cell) => !drawn.some(({ from, to }) => from.row <= row + 15 && to.row >= row && from.column <= column + 8 && to.column >= column)
      && Array.from({ length: 15 * 8 }, (_, at) => this.read({ row: row + Math.floor(at / 8), column: column + at % 8 }, page)).every(value => value === null);
    const low = Math.max(end.row, ...drawn.map(({ to }) => to.row));
    return [{ row: range.from.row, column: range.to.column + 2 }, { row: range.from.row, column: end.column + 2 }].find(isFree) ?? { row: low + 2, column: range.from.column };
  }
  #shownValue({ row, column }: Cell): Value { const value: unknown = this.page?.getCalculatedValueAt(row - 1, column - 1).toJs(); return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null; }

  clear() { this.here(this.selections.map(range => ({ clear: nameOfRange(range) }))); }
  merge(mode: "cells" | "center" | "across" = "cells") {
    const { selection: range } = this;
    if (!range || sizeOf(range) === 1) return;
    const parts = mode === "across" ? Array.from({ length: range.to.row - range.from.row + 1 }, (_, at) => nameOfRange({ from: { row: range.from.row + at, column: range.from.column }, to: { row: range.from.row + at, column: range.to.column } })) : [nameOfRange(range)];
    this.here([{ unmerge: nameOfRange(range) }, ...parts.map(merge => ({ merge })), ...mode === "center" ? [{ format: nameOf(range.from), align: "center" as const }] : []]);
  }
  addSheet() {
    const taken = new Set(this.#book?.sheetNames.map(each => each.toLowerCase()));
    let number = taken.size + 1;
    while (taken.has(`sheet${number}`)) number++;
    this.do([{ addSheet: `Sheet${number}` }], { go: `Sheet${number}`, select: { from: { row: 1, column: 1 }, to: { row: 1, column: 1 } } });
  }
  insert(axis: "row" | "column", after = false) {
    const { selection: range } = this;
    if (!range) return;
    const count = Math.min(1000, range.to[axis] - range.from[axis] + 1), at = after ? range.to[axis] + 1 : range.from[axis];
    this.here([axis === "row" ? { insertRows: { at, count } } : { insertColumns: { at, count } }]);
  }
  take(axis: "row" | "column") {
    const { selection: range } = this;
    if (!range) return;
    const lines = { at: range.from[axis], count: range.to[axis] - range.from[axis] + 1 };
    this.here([axis === "row" ? { deleteRows: lines } : { deleteColumns: lines }]);
  }

  fill(target: Range) {
    const { page } = this, source = this.selection;
    if (!page || !source) return;
    const down = target.from.column === source.from.column && target.to.column === source.to.column, axis = down ? "row" : "column", other = down ? "column" : "row";
    const back = target.from[axis] < source.from[axis], length = source.to[axis] - source.from[axis] + 1;
    const fresh = back ? { from: target.from, to: { ...target.to, [axis]: source.from[axis] - 1 } } as Range : { from: { ...target.from, [axis]: source.to[axis] + 1 } as Cell, to: target.to };
    if (fresh.to[axis] < fresh.from[axis] || sizeOf(fresh) > 500_000) return;
    const rows: Value[][] = Array.from({ length: fresh.to.row - fresh.from.row + 1 }, () => []);
    for (let line = source.from[other]; line <= source.to[other]; line++) {
      const place = (at: number) => ({ [axis]: at, [other]: line }) as unknown as Cell, cells = Array.from({ length }, (_, at) => place(source.from[axis] + at)), values = cells.map(cell => this.read(cell, page));
      const isDate = /[dy]/iu.test(bare(this.#code(cells[0]!, page))), next = goesOn(values, isDate);
      for (let at = fresh.from[axis]; at <= fresh.to[axis]; at++) {
        const steps = at - source.from[axis], from = (steps % length + length) % length, like = values[from]!, moved = steps - from;
        const value = typeof like === "string" && like.startsWith("=") ? `=${copied(like.slice(1), down ? moved : 0, down ? 0 : moved)}` : values.some(each => typeof each === "string" && each.startsWith("=")) ? like : next(steps);
        rows[down ? at - fresh.from.row : line - fresh.from.row]!.push(value);
      }
    }
    this.here([{ copy: nameOfRange(source), to: nameOfRange(fresh), only: "look" }, { rows, at: nameOf(fresh.from) }], { select: target });
  }

  // Copy and paste

  #data(controller: XlsxViewerController, options?: Parameters<XlsxViewerController["getClipboardData"]>[0]) {
    const data = controller.getClipboardData(options), { selection, page, used } = this;
    if (!data || !selection || !page || controller.selectionRanges.length > 1) { this.#copied = undefined; return data; }
    const range = isWhole(selection) ? { from: selection.from, to: { row: Math.min(selection.to.row, Math.max(selection.from.row, used?.to.row ?? 1)), column: Math.min(selection.to.column, Math.max(selection.from.column, used?.to.column ?? 1)) } } : selection;
    const rows = Array.from({ length: range.to.row - range.from.row + 1 }, (_, down) => Array.from({ length: range.to.column - range.from.column + 1 }, (_, right) => this.read({ row: range.from.row + down, column: range.from.column + right }, page)));
    const merges = (controller.activeSheet?.mergedRanges ?? []).map(rangeOf).filter(({ from, to }) => from.row >= range.from.row && to.row <= range.to.row && from.column >= range.from.column && to.column <= range.to.column);
    this.#copied = { data, sheet: this.sheet, range, rows, merges, cut: false };
    return data;
  }
  async copy() {
    const data = this.#data(this.#controller);
    if (!data) return false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([data.html], { type: "text/html" }), "text/plain": new Blob([data.text], { type: "text/plain" }) })]);
      return true;
    } catch { await navigator.clipboard?.writeText(data.text).catch(() => {}); return true; }
  }
  /** Writes the cells into the clipboard of the browser and takes them away here. */
  cut(clipboard: DataTransfer | null) {
    const data = this.#data(this.#controller);
    if (!data) return false;
    if (clipboard) { clipboard.setData("text/plain", data.text); clipboard.setData("text/html", data.html); clipboard.setData(structuredType, data.structured); } else void this.copy();
    if (this.#copied) this.#copied.cut = true;
    this.clear();
    return true;
  }
  async paste(clipboard?: DataTransfer | null): Promise<boolean> {
    let text = clipboard?.getData("text/plain") ?? "", structured = clipboard?.getData(structuredType) ?? "";
    let picture: Blob | undefined = [...clipboard?.files ?? []].find(({ type }) => type.startsWith("image/"));
    if (!clipboard) {
      try {
        for (const item of await navigator.clipboard.read()) {
          if (item.types.includes("text/plain")) text = await (await item.getType("text/plain")).text();
          const image = item.types.find(type => type.startsWith("image/"));
          if (image) picture = await item.getType(image);
        }
      } catch { text = await navigator.clipboard?.readText().catch(() => "") ?? ""; }
    }
    const own = this.#copied, isOwn = own && (structured ? structured === own.data.structured : same(text, own.data.text));
    if (isOwn && own.rows.some(row => row.some(value => value !== null)) || isOwn && !text.trim()) return this.#pasteOwn(own);
    if (structured) return this.#pasteFromPebble(structured) || this.#pasteText(text);
    if (text) return this.#pasteText(text);
    return picture !== undefined && this.picture(picture as File);
  }
  #pasteOwn({ sheet, range, rows, merges, cut }: Copied) {
    const { selection } = this;
    if (!selection) return false;
    const high = rows.length, wide = rows[0]?.length ?? 0, times = (length: number, own: number) => length % own === 0 && length < 100_000 ? length / own : 1;
    // One row can fill several, as in Excel.
    const down = times(selection.to.row - selection.from.row + 1, high), right = times(selection.to.column - selection.from.column + 1, wide);
    const to: Range = { from: selection.from, to: { row: selection.from.row + high * down - 1, column: selection.from.column + wide * right - 1 } };
    if (to.to.row > lastRow || to.to.column > lastColumn) return false;
    const next = Array.from({ length: high * down }, (_, row) => Array.from({ length: wide * right }, (_, column) => {
      const value = rows[row % high]![column % wide]!, from = { row: range.from.row + row % high, column: range.from.column + column % wide };
      return typeof value === "string" && value.startsWith("=") && !cut ? copiedTo(value, to.from.row + row - from.row, to.from.column + column - from.column) : value;
    }));
    const isThere = this.#pageOf(sheet) !== undefined;
    return this.here([
      ...isThere ? [{ copy: nameOfRange(range), to: nameOfRange(to), ...sheet !== this.sheet && { from: sheet }, only: "look" as const }] : [], { rows: next, at: nameOf(to.from) },
      ...merges.length && down * right === 1 ? [{ unmerge: nameOfRange(to) }, ...merges.map(({ from, to: end }) => ({ merge: nameOfRange({ from: { row: from.row - range.from.row + to.from.row, column: from.column - range.from.column + to.from.column }, to: { row: end.row - range.from.row + to.from.row, column: end.column - range.from.column + to.from.column } }) }))] : [],
    ], { select: to });
  }
  /** From another workbook that is open in Pebble. */
  #pasteFromPebble(structured: string) {
    const { selection } = this;
    type Given = { cells?: { rowOffset: number; colOffset: number; formula?: string; value?: Value; numberFormat?: string }[] };
    let given: Given;
    try { given = JSON.parse(structured) as Given; } catch { return false; }
    if (!selection || !Array.isArray(given.cells) || !given.cells.length) return false;
    const cells = given.cells.map(({ rowOffset, colOffset, ...each }) => ({ name: nameOf({ row: selection.from.row + rowOffset, column: selection.from.column + colOffset }), ...each }));
    const codes = new Map<string, string[]>();
    for (const { name, numberFormat } of cells) if (numberFormat) codes.set(numberFormat, [...codes.get(numberFormat) ?? [], name]);
    return this.here([{ set: Object.fromEntries(cells.map(({ name, formula, value }) => [name, formula ? `=${formula.replace(/^=/u, "")}` : typeof value === "string" ? asIs(value) : value ?? null])) }, ...[...codes].map(([number, names]) => ({ format: names.join(","), number }))]);
  }
  #pasteText(text: string) {
    const { selection, page } = this, rows = tableOf(text);
    if (!selection || !page || !rows.length) return false;
    const one = rows.length === 1 && rows[0]!.length === 1 && sizeOf(selection) <= many;
    const cells = one ? cellsIn(selection).map(cell => ({ cell, text: rows[0]![0]! })) : rows.flatMap((row, down) => row.map((text, right) => ({ cell: { row: selection.from.row + down, column: selection.from.column + right }, text })));
    const fits = cells.filter(({ cell: { row, column } }) => row <= lastRow && column <= lastColumn && !page.isMergedSecondary(row - 1, column - 1));
    const last = fits.at(-1)?.cell;
    this.enter(fits, last && !one ? { select: { from: selection.from, to: { row: last.row, column: Math.min(lastColumn, selection.from.column + Math.max(...rows.map(row => row.length)) - 1) } } } : {});
    return true;
  }
  picture(picture: File) {
    const at = this.selection?.from ?? { row: 1, column: 1 };
    void import("@/lib/pictures").then(async ({ asPicture }) => {
      const file = await asPicture(picture);
      this.here([{ picture: "picture", at: nameOf(at) }], { picture: { data: new Uint8Array(await file.arrayBuffer()), mediaType: file.type } });
    }).catch(error => this.#tell((error as Error).message || "The picture could not be added."));
    return true;
  }

  // What the others do

  /** Brings the grid to where the workbook is, as soon as the person's hands are off it. */
  show() {
    const { state } = this.#open, last = this.#shown, book = this.#book;
    if (!book || this.#taking || state === last || this.#isHeld()) return;
    const select = this.#next.select;
    if (state.file !== last.file || !this.#showCells(last.ops, state.ops)) return void this.#take(state);
    this.#shown = state;
    this.#next = {};
    if (select) this.#controller.selectRange(inGrid(select));
  }

  /** Writes only the cells that are others now. Says no when it is about more than cells. */
  #showCells(last: readonly SheetOp[], next: readonly SheetOp[]) {
    const { ops: base } = this.#base;
    if (!begins(next, base) || !begins(last, base)) return false;
    let at = base.length;
    while (at < last.length && at < next.length && isSame(last[at], next[at])) at++;
    const gone = last.slice(at), added = next.slice(at);
    if (!gone.length && !added.length) return true;
    const changes = [...gone, ...added].flatMap(op => "change" in op ? [op.change] : []);
    if (changes.length < gone.length + added.length || !changes.every(change => isDirect(change) && this.#pageOf(change.sheet))) return false;
    if (!gone.length) for (const change of changes) this.#write(change);
    else {
      const touched = new Map<string, Set<string>>();
      for (const change of changes) for (const range of placesOf(change)) for (const cell of cellsIn(range)) touched.set(change.sheet!, (touched.get(change.sheet!) ?? new Set()).add(nameOf(cell)));
      const before = this.#before();
      if (!before || [...touched.keys()].some(name => !before.sheetNames.includes(name))) return false;
      for (const [name, cells] of touched) {
        const page = this.#pageOf(name)!, was = before.getSheetByName(name) as Page;
        for (const each of cells) putBack(page, was, rangeAt(each)!.from);
      }
      for (const op of next.slice(base.length)) if ("change" in op && isDirect(op.change)) this.#write(op.change, touched.get(op.change.sheet!) ?? new Set());
    }
    this.#controller.recalculate();
    return true;
  }
  #before() {
    const { snapshot } = this.#base;
    if (!snapshot) return;
    return this.#base.book ??= (this.#book!.constructor as unknown as { fromSnapshot(snapshot: Uint8Array): Book }).fromSnapshot(snapshot);
  }
  #write(change: SheetChange, only?: Set<string>) {
    const page = this.#pageOf(change.sheet);
    if (!page) return;
    const put = (cell: Cell, value: Value) => { if (!only || only.has(nameOf(cell))) putValue(page, cell, value); };
    if ("set" in change) for (const [name, value] of Object.entries(change.set)) { const range = rangeAt(name)!; for (const cell of cellsIn(range)) put(cell, typeof value === "string" && value.startsWith("=") ? copiedTo(value, cell.row - range.from.row, cell.column - range.from.column) : value); }
    else if ("rows" in change) { const [{ from }] = placesOf(change) as [Range]; change.rows.forEach((row, down) => row.forEach((value, right) => put({ row: from.row + down, column: from.column + right }, value))); }
    else if ("clear" in change) for (const cell of cellsIn(this.#known(rangeAt(change.clear)!, page))) put(cell, null);
    else if ("format" in change) for (const range of placesOf(change)) {
      const { border } = change, style = styleOf(change);
      if (!only && border !== "outside") page.setRangeStyle(nameOfRange(range), style);
      else for (const cell of cellsIn(range)) if (!only || only.has(nameOf(cell))) page.setCellStyleAt(cell.row - 1, cell.column - 1, { ...style, ...border === "outside" && { border: edges({ top: cell.row === range.from.row, bottom: cell.row === range.to.row, left: cell.column === range.from.column, right: cell.column === range.to.column }) } });
    }
  }
  #known({ from, to }: Range, page: Page): Range { const used = usedOf(page); return { from, to: { row: Math.min(to.row, (used?.[2] ?? 0) + 1), column: Math.min(to.column, (used?.[3] ?? 0) + 1) } }; }

  /** Gives the grid the whole workbook as it is now. */
  async #take(state: SheetState) {
    const next = this.#next, { sheet, selection } = this, stop = new AbortController();
    // The cells that the person is at can have moved, and their sheet can have another name.
    const probe: SheetState = { file: this.#shown.file, ops: [...this.#shown.ops, { id: "probe", change: { sheet, clear: selection ? nameOfRange(selection) : "A1" } }] };
    const found = mergeSheets(this.#shown, probe, state).ops.find(({ id }) => id === "probe"), place = found && "change" in found ? found.change as { sheet: string; clear: string } : undefined;
    const moved = selection && place && place.clear !== nameOfRange(selection) ? rangeAt(place.clear) : undefined;
    this.#next = {};
    this.#taking = { state, stop, go: next.go, select: next.select ?? moved };
    clearTimeout(this.#retry);
    try {
      const bytes = writeSheetFile(state);
      await this.#controller.transformWorkbook(() => { if (this.#isHeld()) stop.abort(); return { bytes, activeSheetName: next.go ?? place?.sheet ?? sheet }; }, "live", stop.signal);
    } catch (error) {
      this.#taking = undefined;
      this.#next = { ...next, ...this.#next };
      const again = stop.signal.aborted || /changed during/u.test(String(error));
      if (!again) console.error("The grid could not take the workbook.", error);
      this.#retry = setTimeout(() => this.show(), again ? 60 : 3000);
    }
  }
}

type Color = { colorType?: string; hex?: string; r?: number; g?: number; b?: number };
/** How a cell looks, as the grid says it. */
export type Look = {
  font?: { name?: string; size?: number; bold?: boolean; italic?: boolean; underline?: string; strikethrough?: boolean; color?: Color };
  fill?: { fillType?: string; color?: Color }; alignment?: { horizontal?: string; vertical?: string; wrapText?: boolean }; numberFormat?: { formatString?: string };
};

/** Whether the grid can do it cell by cell. */
const isDirect = (change: SheetChange): boolean => {
  if (!isOfCells(change)) return false;
  const isDate = (value: Value) => typeof value === "string" && /^\d{4}-\d\d-\d\d/u.test(value);
  if ("set" in change && Object.values(change.set).some(isDate) || "rows" in change && change.rows.some(row => row.some(isDate))) return false;
  return "clear" in change || placesOf(change).every(range => !isWhole(range)) && placesOf(change).reduce((sum, range) => sum + sizeOf(range), 0) <= many;
};
const usedOf = (page: Page) => page.usedRange() as [number, number, number, number] | null | undefined;
function cellsIn({ from, to }: Range): Cell[] { const cells: Cell[] = []; for (let row = from.row; row <= to.row; row++) for (let column = from.column; column <= to.column; column++) cells.push({ row, column }); return cells; }
function putValue(page: Page, cell: Cell, value: Value) {
  if (typeof value === "string" && /^=./u.test(value)) page.setFormula(nameOf(cell), value);
  else page.setCell(nameOf(cell), value === null ? "" : typeof value === "string" ? value.replace(/^'(?==|\d{4}-\d\d-\d\d)/u, "") : value);
}
function putBack(page: Page, was: Page, { row, column }: Cell) {
  type Keeps = { getValueSnapshotAt(row: number, column: number): unknown; restoreValueSnapshotAt(row: number, column: number, value: unknown): void };
  const formula = was.getFormulaAt(row - 1, column - 1), value = (was as unknown as Keeps).getValueSnapshotAt(row - 1, column - 1);
  if (formula) page.setFormula(nameOf({ row, column }), formula); else if (value) (page as unknown as Keeps).restoreValueSnapshotAt(row - 1, column - 1, value); else page.setCell(nameOf({ row, column }), "");
  page.setCellStyleAt(row - 1, column - 1, was.getCellStyleAt(row - 1, column - 1) ?? plain);
}
const plain: XlsxCellStyleInput = { font: { bold: false, italic: false, underline: "none", strikethrough: false, color: { colorType: "theme", themeIndex: 1, tint: 0 } }, fill: { fillType: "none" }, border: {}, alignment: { horizontal: "general", vertical: "bottom", wrapText: false }, numberFormat: { formatString: "General" } } as XlsxCellStyleInput;

const color = (name: string) => ({ colorType: "rgb" as const, hex: hex(name) });
const edges = (sides: Partial<Record<"top" | "bottom" | "left" | "right", boolean>>) => Object.fromEntries(Object.entries(sides).filter(([, on]) => on).map(([side]) => [side, { style: "thin", color: color("#bfbfbf") }]));
function styleOf({ bold, italic, underline, strike, color: ink, fill, size, font, align, vertical, wrap, number, border }: CellFormat): XlsxCellStyleInput {
  const letters = { bold, italic, underline: underline === undefined ? undefined : underline ? "single" : "none", strikethrough: strike, size, name: font, color: ink === undefined ? undefined : color(ink) };
  const place = { horizontal: align, vertical: vertical === "middle" ? "center" : vertical, wrapText: wrap }, given = <Parts extends object>(parts: Parts) => Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== undefined));
  const all = { top: true, bottom: true, left: true, right: true };
  return {
    ...Object.keys(given(letters)).length && { font: given(letters) }, ...Object.keys(given(place)).length && { alignment: given(place) }, ...number !== undefined && { numberFormat: { formatString: number } },
    ...fill !== undefined && { fill: fill === "none" ? { fillType: "none" } : { fillType: "solid", color: color(fill) } },
    ...border !== undefined && border !== "outside" && { border: border === "none" ? { top: { style: "none" }, bottom: { style: "none" }, left: { style: "none" }, right: { style: "none" } } : edges(border === "all" ? all : { [border]: true }) },
  } as XlsxCellStyleInput;
}

/** Where a chart or picture stands: its cell, and centimeters from there. */
function placeIn({ left, top, width, height }: XlsxImageRect, { columnWidths, rowHeights }: XlsxDrawingLayout) {
  const find = (place: number, sizes: readonly number[]) => { let at = 0, rest = Math.max(0, place); while (at < sizes.length - 1 && rest >= sizes[at]!) rest -= sizes[at++]!; return { at: at + 1, rest }; };
  const column = find(left, columnWidths), row = find(top, rowHeights), centimeters = (pixels: number) => Number((pixels / perCentimeter).toFixed(3));
  return { at: nameOf({ row: row.at, column: column.at }), right: centimeters(column.rest), down: centimeters(row.rest), width: centimeters(width), height: centimeters(height) };
}

const sheetsSeen = new WeakMap<XlsxSheetData, XlsxSheetData>();
/** The grid writes cells without a look of their own too small. Here they get the look that the workbook has for them. */
function withPlain(sheet: XlsxSheetData) {
  if (!sheet.styleById[0]) return sheet;
  const made = sheetsSeen.get(sheet) ?? { ...sheet, colStyleIds: new Proxy(sheet.colStyleIds, { get: (ids, column) => typeof column === "string" && /^\d+$/u.test(column) ? ids[Number(column)] ?? 0 : Reflect.get(ids, column) as number }) };
  sheetsSeen.set(sheet, made);
  return made;
}
/** How a number is written, without the words in it. */
const bare = (code: string) => code.replace(/"[^"]*"|\[[^\]]*\]/gu, "");
/** Whether 1/2/2027 is in January. */
const monthFirst = typeof navigator !== "undefined" && new Intl.DateTimeFormat(navigator.language).formatToParts().find(({ type }) => type === "day" || type === "month")?.type === "month";
const same = (one: string, other: string) => one.replace(/\r\n/gu, "\n").trimEnd() === other.replace(/\r\n/gu, "\n").trimEnd();
/** The cells of a text that was copied from a spreadsheet or a table. */
export function tableOf(text: string): string[][] {
  const rows: string[][] = [], source = text.replace(/\r\n?/gu, "\n").replace(/\n$/u, "");
  let row: string[] = [], at = 0;
  if (!source) return rows;
  while (at <= source.length) {
    let cell = "";
    if (source[at] === "\"" && /^"(?:[^"]|"")*"(?=\t|\n|$)/u.test(source.slice(at))) {
      const [quoted] = /^"(?:[^"]|"")*"/u.exec(source.slice(at))!;
      cell = quoted.slice(1, -1).replaceAll("\"\"", "\"");
      at += quoted.length;
    } else { const end = source.slice(at).search(/[\t\n]/u); cell = end < 0 ? source.slice(at) : source.slice(at, at + end); at += cell.length; }
    row.push(cell);
    if (source[at] !== "\t") { rows.push(row); row = []; }
    at++;
  }
  return rows;
}
