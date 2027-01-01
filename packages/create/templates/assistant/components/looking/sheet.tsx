import "../office/sheet.css";
import { useXlsxViewerController, XlsxViewer, type XlsxImageAnchor, type XlsxSheetData, type XlsxViewerController } from "@extend-ai/react-xlsx";
import { lastColumn, lastRow, nameOfRange, rangeAt, type Range } from "@/lib/office/references";
import { draw, pictureOf, settled } from "./drawn";
import type { Pages } from "./pages";

/** A picture holds no more than this. The rest of a sheet comes in others. */
const largest = { width: 1400, height: 1100 };
/** The numbers of the rows, and the letters of the columns. */
const edge = { width: 40, height: 24 };

/** The cells of a sheet with their charts and pictures: all that are used, or those of a `range`. */
export async function sheetPages(file: Uint8Array, { sheet, range }: { sheet?: string; range?: string } = {}): Promise<Pages> {
  let book!: XlsxViewerController; // From the first time that it is drawn.
  const copy = file.slice().buffer as ArrayBuffer;
  function Sheet() {
    book = useXlsxViewerController({ file: copy, fileName: "workbook.xlsx", maxFileSizeBytes: Infinity });
    return <div className="sheet-grid h-full"><XlsxViewer controller={book} readOnly isDark={false} rounded={false} showDefaultToolbar={false} showPivotTableControls={false} height="100%" selectionColor="transparent" selectionFillColor="transparent" selectionHeaderColor="#fafafa" headerBackgroundColor="#fafafa" headerTextColor="#71717a" /></div>;
  }
  const { box, close } = draw(<Sheet />, { ...largest, light: true });
  try {
    const ready = () => book?.activeSheet && !book.isLoading && !book.isChartsLoading;
    await settled(box, ready);
    const names = book.sheets.map(({ name }) => name), at = sheet === undefined ? book.activeSheetIndex : names.indexOf(sheet);
    if (at < 0) throw new Error(`There is no sheet "${sheet}". There are: ${names.join(", ")}.`);
    if (at !== book.activeSheetIndex) { book.setActiveSheetIndex(at); await settled(box, () => ready() && book.activeSheetIndex === at); }
    const used = usedOf(book), asked = range === undefined ? used : rangeAt(range);
    // Whole rows and columns end where the sheet does.
    const wanted = asked && { from: asked.from, to: { row: asked.to.row === lastRow ? Math.max(asked.from.row, used?.to.row ?? 1) : asked.to.row, column: asked.to.column === lastColumn ? Math.max(asked.from.column, used?.to.column ?? 1) : asked.to.column } };
    if (!wanted) throw new Error(range === undefined ? "This sheet is empty." : `"${range}" is no range, such as "A1:F40".`);

    const { hiddenCols = [], hiddenRows = [], freezePanes } = book.activeSheet!, size = sizesOf(book.activeSheet!);
    const columns = lengths(size.column, hiddenCols), rows = lengths(size.row, hiddenRows);
    // Rows and columns that stay in sight are on each picture.
    const across = partsOf(wanted.from.column, wanted.to.column, columns, freezePanes?.col ?? 0, largest.width - edge.width);
    const down = partsOf(wanted.from.row, wanted.to.row, rows, freezePanes?.row ?? 0, largest.height - edge.height);
    const parts = down.flatMap(row => across.map(column => ({ row, column })));
    return {
      count: parts.length, close,
      name: number => { const { row, column } = parts[number - 1]!; return `${names[at]} ${nameOfRange({ from: { row: row.from, column: column.from }, to: { row: row.to, column: column.to } })}`; },
      notes: names.length > 1 ? [`The sheets are ${names.join(", ")}. This is ${names[at]}.`] : [],
      page: async number => {
        const { row, column } = parts[number - 1]!, grid = box.querySelector<HTMLElement>("[role=grid]")!;
        grid.scrollTo(column.start, row.start);
        await settled(box);
        // The viewer pins what it draws to the part in sight, and the picture would move it once more.
        for (const way of ["scrollLeft", "scrollTop"]) Object.defineProperty(grid, way, { value: 0, configurable: true });
        try { return await pictureOf(grid, { part: { x: 0, y: 0, width: edge.width + column.length, height: edge.height + row.length } }); }
        finally { Reflect.deleteProperty(grid, "scrollLeft"); Reflect.deleteProperty(grid, "scrollTop"); }
      },
    };
  } catch (error) { close(); throw error; }
}

/** How large the viewer draws a column and a row. It measures the workbook's own font for that, and `colWidthOverridesPx` is a few pixels off. */
function sizesOf({ officeLayout: drawn, colWidthOverridesPx, rowHeightOverridesPx, defaultColWidthPx, defaultRowHeightPx }: XlsxSheetData) {
  return {
    column: (at: number) => drawn ? drawn.columns[at]?.sizePx ?? drawn.defaultColumnPx : colWidthOverridesPx[at] ?? defaultColWidthPx,
    row: (at: number) => drawn ? drawn.rows[at]?.sizePx ?? drawn.defaultRowPx : rowHeightOverridesPx[at] ?? defaultRowHeightPx,
  };
}

const lengths = (size: (at: number) => number, hidden: number[]) => {
  const none = new Set(hidden);
  return (from: number, to: number) => { let all = 0; for (let each = from; each <= to; each++) all += none.has(each - 1) ? 0 : size(each - 1); return all; };
};

type Part = { from: number; to: number; /** How far the grid is moved. */ start: number; length: number };
/** Cuts rows or columns into parts that fit into a picture. */
function partsOf(from: number, to: number, length: (from: number, to: number) => number, frozen: number, most: number): Part[] {
  const parts: Part[] = [], fixed = length(1, frozen);
  while (from <= to) {
    const isFrozen = from <= frozen, before = isFrozen ? length(1, from - 1) : fixed;
    let last = from, size = before + length(from, from);
    while (last < to && size + length(last + 1, last + 1) <= most) size += length(++last, last);
    parts.push({ from, to: last, start: isFrozen ? 0 : length(1, from - 1) - fixed, length: Math.min(size, most) });
    from = last + 1;
  }
  return parts;
}

/** From A1 to the last cell that has something in it or a chart over it. */
function usedOf({ activeSheet, charts, images, shapes }: XlsxViewerController): Range | undefined {
  const { maxUsedCol, maxUsedRow } = activeSheet!, size = sizesOf(activeSheet!);
  const ends = [...charts, ...images, ...shapes].flatMap(({ anchor }) => endOf(anchor, size.column(-1), size.row(-1)) ?? []);
  const row = Math.max(maxUsedRow, ...ends.map(end => end.row)), column = Math.max(maxUsedCol, ...ends.map(end => end.column));
  return row < 0 || column < 0 ? undefined : { from: { row: 1, column: 1 }, to: { row: row + 1, column: column + 1 } };
}
const pixels = (emu: number) => emu / 9525;
function endOf(anchor: XlsxImageAnchor, width: number, height: number) {
  if ("to" in anchor) return { row: anchor.to.row, column: anchor.to.col };
  if ("from" in anchor) return { row: anchor.from.row + Math.ceil(pixels(anchor.from.rowOffsetEmu + anchor.sizeEmu.cy) / height), column: anchor.from.col + Math.ceil(pixels(anchor.from.colOffsetEmu + anchor.sizeEmu.cx) / width) };
}
