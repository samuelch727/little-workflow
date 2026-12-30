"use client";

import "./sheet.css";
import { useXlsxViewerController, XlsxViewer, type XlsxContextMenuRenderProps } from "@extend-ai/react-xlsx";
import { XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { assistant as name } from "@/lib/brand";
import type { Editable, LiveStatus } from "@/lib/live/session";
import { placesOf, type SheetState } from "@/lib/live/sheet";
import { nameOfRange, rangeAt } from "@/lib/office/references";
import { cn } from "@/lib/utils";
import { colorOf } from "./live";
import { SheetGrid } from "./sheet-grid";
import { SheetMenu } from "./sheet-menu";
import { FormulaBar, SheetTabs, SheetTools } from "./sheet-tools";
import { assistantColor, assistantStays, useNarrow } from "./shared";

type Props = { document: Editable<SheetState>; status: LiveStatus; mayChange: boolean };
/** Where somebody is, for the others to see. */
type Cursor = { sheet: string; range: string };
const isCursor = (cursor: unknown): cursor is Cursor => { const { sheet, range } = (cursor ?? {}) as Partial<Cursor>; return typeof sheet === "string" && typeof range === "string" && rangeAt(range) !== undefined; };

/** A workbook, with everybody's cells in it. */
export function SheetEditor({ document: open, status, mayChange }: Props) {
  const [problem, setProblem] = useState<string>(), [box, narrow] = useNarrow();
  const grid = useMemo(() => new SheetGrid(open, mayChange, setProblem), [open, mayChange]);
  // Whether somebody may change it is the matter of `grid`. The others' changes come into a workbook that a reader has open too.
  const controller = useXlsxViewerController({ file: grid.file, fileName: "workbook.xlsx", maxFileSizeBytes: Infinity });
  useLayoutEffect(() => grid.use(controller), [grid, controller]);
  useEffect(() => grid.listen(box.current!), [grid, box]);
  const shown = useMemo(() => grid.wrap(controller, open.canUndo, open.canRedo), [grid, controller, open.canUndo, open.canRedo]);

  const { activeCellAddress, selection, activeSheet } = controller, range = grid.selection && nameOfRange(grid.selection), sheet = activeSheet?.name;
  useEffect(() => { if (sheet && range) open.point({ sheet, range } satisfies Cursor); }, [open, sheet, range, activeCellAddress, selection]);
  const written = useWritten(open);
  const people = [
    ...status.others.flatMap(({ person, name, cursor }) => isCursor(cursor) ? [{ name: name.split(" ")[0]!, color: colorOf(person), ...cursor }] : []),
    ...written.map(each => ({ name, color: assistantColor, ...each })),
  ].filter(({ sheet }) => controller.sheets.some(each => each.name === sheet));
  const places = JSON.stringify(people.map(({ sheet, range }) => `'${sheet.replaceAll("'", "''")}'!${range}`)), marked = useMemo(() => JSON.parse(places) as string[], [places]);

  // After a click on a button or in a menu, the keys belong to the cells again.
  const back = (event: React.MouseEvent) => { if (event.detail > 0) setTimeout(() => { const { activeElement: now } = document; if (now === document.body || now?.matches("button:not([aria-expanded=true])") && box.current?.contains(now)) box.current?.querySelector<HTMLElement>("[role=grid]")?.focus({ preventScroll: true }); }, 60); };
  return <div ref={box} className="flex min-h-0 flex-1 flex-col" onClick={back} onCut={event => { if (mayChange && inGrid(event.target) && grid.cut(event.clipboardData)) event.preventDefault(); }} onKeyDownCapture={event => { if (mayChange && inGrid(event.target)) keyIn(event, grid); else stepOn(event, grid); }}>
    {mayChange && <SheetTools {...{ grid, controller: shown, narrow }} />}
    <FormulaBar {...{ grid, controller: shown, mayChange }} />
    {problem && <p role="alert" className="flex items-start gap-2 border-b px-4 py-2 text-sm text-destructive"><span className="flex-1">{problem}</span><button type="button" aria-label="Close" onClick={() => setProblem(undefined)}><XIcon className="size-4" /></button></p>}
    <style>{people.map(({ name, color }, at) => `[data-xlsx-range-highlight="${at}"]{--who:${color}}[data-xlsx-range-highlight="${at}"]::after{content:${JSON.stringify(name)}}`).join("")}</style>
    <div className={cn("sheet-grid relative min-h-0 flex-1", narrow && "office-narrow")}>
      <XlsxViewer controller={shown} readOnly={!mayChange} isDark={false} rounded={false} showDefaultToolbar={false} showPivotTableControls={false} height="100%" highlightedRanges={marked} autoScrollToHighlightedRanges={false} highlightClassName="sheet-person"
        {...colors} renderContextMenu={(props: XlsxContextMenuRenderProps) => <SheetMenu {...props} grid={grid} mayChange={mayChange} />} loadingState={<Waiting />} />
    </div>
    <SheetTabs {...{ grid, controller: shown, mayChange }} />
  </div>;
}

/** A sheet stays light, as the page of a Word document does: the colors in it were chosen for that. The grid is painted, so it can't use the names of the app's colors. */
const colors = { selectionColor: "#18181b", selectionFillColor: "rgb(24 24 27 / 6%)", selectionHeaderColor: "#e4e4e7", headerBackgroundColor: "#fafafa", headerTextColor: "#71717a" };

const Waiting = () => <div role="status" aria-label="Loading" className="size-full bg-background" />;
/** The grid itself, and not the text of a cell that is written right now. */
const inGrid = (target: EventTarget) => target instanceof HTMLElement && target.closest("[role=grid]") !== null && !target.matches("input, textarea");

/** After a cell was written, Enter goes to the one below. */
function stepOn(event: React.KeyboardEvent, grid: SheetGrid) {
  const cell = grid.selection?.from;
  if (event.key !== "Enter" || event.altKey || event.nativeEvent.isComposing || !cell || !(event.target instanceof HTMLTextAreaElement) || !event.target.closest("[role=grid]")) return;
  const next = { ...cell, row: Math.max(1, cell.row + (event.shiftKey ? -1 : 1)) };
  setTimeout(() => grid.select({ from: next, to: next }));
}
function keyIn(event: React.KeyboardEvent, grid: SheetGrid) {
  const key = event.key.toLowerCase(), look = grid.selection && grid.look(grid.selection.from);
  const stop = (work: () => void) => { event.preventDefault(); event.stopPropagation(); work(); };
  if ((key === "delete" || key === "backspace") && grid.hasDrawing) return stop(() => grid.dropDrawing());
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  if (key === "b") stop(() => grid.format({ bold: !look?.font?.bold }));
  else if (key === "i") stop(() => grid.format({ italic: !look?.font?.italic }));
  else if (key === "u") stop(() => grid.format({ underline: (look?.font?.underline ?? "none") === "none" }));
  else if (key === "y") stop(() => grid.redo());
}

/** The cells that the assistant wrote a moment ago. */
function useWritten(open: Editable<SheetState>) {
  const [written, setWritten] = useState<Cursor[]>([]), known = useRef(open.state), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const end = open.onChange((state, assistant) => {
      const before = new Set(known.current.ops.map(({ id }) => id));
      known.current = state;
      if (!assistant) return;
      const cells = state.ops.flatMap(op => !before.has(op.id) && "change" in op ? placesOf(op.change).map(range => ({ sheet: (op.change as { sheet: string }).sheet, range: nameOfRange(range) })) : []);
      if (!cells.length) return;
      setWritten(cells.slice(0, 40));
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setWritten([]), assistantStays);
    });
    return () => { end(); clearTimeout(timer.current); };
  }, [open]);
  return written;
}
