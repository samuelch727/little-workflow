"use client";

import type { XlsxViewerController } from "@extend-ai/react-xlsx";
import { AlignCenterIcon, AlignLeftIcon, AlignRightIcon, BaselineIcon, BoldIcon, ChevronDownIcon, FunctionSquareIcon, Grid2x2Icon, ItalicIcon, PaintBucketIcon, PlusIcon, Redo2Icon, Rows3Icon, SearchIcon, SigmaIcon, StrikethroughIcon, TableCellsMergeIcon, UnderlineIcon, Undo2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { Chart } from "@/lib/office/chart";
import { nameOfRange } from "@/lib/office/references";
import type { CellFormat } from "@/lib/office/sheet";
import { pickFiles } from "@/lib/pictures";
import { cn } from "@/lib/utils";
import type { SheetGrid } from "./sheet-grid";
import { Example, FindBar, IconRow, InkMenu, keys, SizeMenu, Tool, Toolbar, ToolGap, ToolMenu, useFindKey, ZoomMenu } from "./toolbar";

type Props = { grid: SheetGrid; controller: XlsxViewerController };

/** How a number is written, with an example of each. */
const numbers = [["Automatic", "General", ""], ["Number", "#,##0.00", "1,234.50"], ["Whole number", "#,##0", "1,235"], ["Percent", "0.0%", "12.5%"], ["Date", "yyyy-mm-dd", "2027-01-31"], ["Date and time", "yyyy-mm-dd hh:mm", "2027-01-31 09:30"], ["Text", "@", ""]] as const;
const moneys = [["Dollar", '"$"#,##0.00', "$1,234.50"], ["Euro", '#,##0.00 "€"', "1,234.50 €"], ["Pound", '"£"#,##0.00', "£1,234.50"], ["New Taiwan dollar", '"NT$"#,##0', "NT$1,235"], ["Yen or yuan", '"¥"#,##0', "¥1,235"]] as const;
const charts: [string, Chart["kind"]][] = [["Columns", "columns"], ["Bars", "bars"], ["Lines", "lines"], ["Area", "area"], ["Pie", "pie"], ["Ring", "ring"]];
const sums = [["Sum", "SUM"], ["Average", "AVERAGE"], ["Count", "COUNT"], ["Smallest", "MIN"], ["Largest", "MAX"]] as const;

/** A number with one more or one less place after the point. */
export function withPlaces(code: string, more: 1 | -1) {
  const base = code === "General" || code === "@" ? "0" : code;
  return base.replace(/((?:#,##|#)?0)(?:\.(0+))?/gu, (_, whole: string, places = "") => { const count = Math.max(0, places.length + more); return count ? `${whole}.${"0".repeat(count)}` : whole; });
}

const alignIcons = { left: AlignLeftIcon, center: AlignCenterIcon, right: AlignRightIcon } as const;

export function SheetTools({ grid, controller, mayChange }: Props & { mayChange: boolean }) {
  const [finding, setFinding] = useState(false), zoom = controller.zoomScale;
  useFindKey(() => setFinding(true));
  const back = () => document.querySelector<HTMLElement>("[role=grid]")?.focus({ preventScroll: true });
  if (finding) return <Find {...{ grid, controller }} onClose={() => { setFinding(false); back(); }} />;
  return <Toolbar label="Sheet tools" back={back} end={<Tool label="Find" keys={keys("Mod+F")} onClick={() => setFinding(true)}><SearchIcon /></Tool>}>
    {mayChange && <CellTools {...{ grid, controller }} />}
    <span className="flex-1" />
    <ZoomMenu zoom={zoom / 100} levels={[0.5, 0.75, 1, 1.25, 1.5, 2]} onPick={level => controller.setZoomScale(level * 100)} />
  </Toolbar>;
}

function CellTools({ grid, controller }: Props) {
  const { from } = grid.selection ?? {}, look = from && grid.look(from), code = look?.numberFormat?.formatString ?? "General", font = look?.font, place = look?.alignment;
  const format = (change: CellFormat) => () => void grid.format(change), usual = controller.activeSheet?.styleById[0] as typeof look, size = Math.round(font?.size ?? usual?.font?.size ?? 11);
  const known = [...numbers, ...moneys].find(([, each]) => each === code)?.[0], isMerged = from && controller.activeSheet?.mergedRanges?.some(({ start }) => start.row === from.row - 1 && start.col === from.column - 1);
  const side = place?.horizontal === "center" || place?.horizontal === "right" ? place.horizontal : "left", Side = alignIcons[side];
  return <>
    <Tool label="Undo" keys={keys("Mod+Z")} disabled={!controller.canUndo} onClick={() => controller.undo()}><Undo2Icon /></Tool>
    <Tool label="Redo" keys={keys("Mod+Shift+Z")} disabled={!controller.canRedo} onClick={() => controller.redo()}><Redo2Icon /></Tool>
    <ToolGap />
    <ToolMenu label="Number format" shown={<span className="w-20 truncate text-left">{known ?? (/[dy]/u.test(code) ? "Date" : code.includes("%") ? "Percent" : "Custom")}</span>}>
      {numbers.map(([label, each, example]) => <DropdownMenuCheckboxItem closeOnClick key={each} checked={each === code} onClick={format({ number: each })}>{label}<Example>{example}</Example></DropdownMenuCheckboxItem>)}
      <DropdownMenuSeparator />
      {moneys.map(([label, each, example]) => <DropdownMenuCheckboxItem closeOnClick key={each} checked={each === code} onClick={format({ number: each })}>{label}<Example>{example}</Example></DropdownMenuCheckboxItem>)}
      <DropdownMenuSeparator />
      <DropdownMenuItem closeOnClick={false} onClick={() => void grid.format({ number: withPlaces(code, 1) })}>More decimals<Example>.00</Example></DropdownMenuItem>
      <DropdownMenuItem closeOnClick={false} onClick={() => void grid.format({ number: withPlaces(code, -1) })}>Fewer decimals<Example>.0</Example></DropdownMenuItem>
    </ToolMenu>
    <SizeMenu size={size} onPick={size => void grid.format({ size })} />
    <ToolGap />
    <Tool label="Bold" keys={keys("Mod+B")} on={font?.bold} onClick={format({ bold: !font?.bold })}><BoldIcon /></Tool>
    <Tool label="Italic" keys={keys("Mod+I")} on={font?.italic} onClick={format({ italic: !font?.italic })}><ItalicIcon /></Tool>
    <Tool label="Underline" keys={keys("Mod+U")} on={(font?.underline ?? "none") !== "none"} onClick={format({ underline: (font?.underline ?? "none") === "none" })}><UnderlineIcon /></Tool>
    <Tool label="Strikethrough" on={font?.strikethrough} onClick={format({ strike: !font?.strikethrough })}><StrikethroughIcon /></Tool>
    <InkMenu label="Text color" icon={<BaselineIcon />} onPick={color => void grid.format({ color: color ?? "#000000" })} />
    <InkMenu label="Fill color" icon={<PaintBucketIcon />} none="No fill" onPick={color => void grid.format({ fill: color ?? "none" })} />
    <ToolGap />
    <ToolMenu label="Align" shown={<Side />}>
      <IconRow label="Align" choices={(["left", "center", "right"] as const).map(each => { const Icon = alignIcons[each]; return { label: { left: "Left", center: "Center", right: "Right" }[each], icon: <Icon />, on: place?.horizontal === each, run: format({ align: each }) }; })} />
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem closeOnClick checked={place?.wrapText ?? false} onClick={format({ wrap: !place?.wrapText })}>Wrap text</DropdownMenuCheckboxItem>
    </ToolMenu>
    <ToolMenu label="Borders" shown={<Grid2x2Icon />}>
      {([["All", "all"], ["Outside", "outside"], ["Top", "top"], ["Bottom", "bottom"], ["None", "none"]] as const).map(([label, border]) => <DropdownMenuItem key={border} onClick={format({ border })}>{label}</DropdownMenuItem>)}
    </ToolMenu>
    <Tool label={isMerged ? "Split cells" : "Merge cells"} on={isMerged} onClick={() => isMerged ? controller.unmergeSelection() : grid.merge("center")}><TableCellsMergeIcon /></Tool>
    <ToolGap />
    <ToolMenu label="Insert" shown={<span className="flex items-center gap-1.5"><PlusIcon />Insert</span>}>
      <DropdownMenuItem onClick={() => grid.insert("row")}>Row above</DropdownMenuItem><DropdownMenuItem onClick={() => grid.insert("row", true)}>Row below</DropdownMenuItem>
      <DropdownMenuItem onClick={() => grid.insert("column")}>Column left</DropdownMenuItem><DropdownMenuItem onClick={() => grid.insert("column", true)}>Column right</DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => void pickFiles("image/*").then(([file]) => file && grid.picture(file))}>Picture</DropdownMenuItem>
      <DropdownMenuSub><DropdownMenuSubTrigger>Chart</DropdownMenuSubTrigger><DropdownMenuSubContent>{charts.map(([label, kind]) => <DropdownMenuItem key={kind} onClick={() => grid.chart(kind)}>{label}</DropdownMenuItem>)}</DropdownMenuSubContent></DropdownMenuSub>
    </ToolMenu>
    <ToolMenu label="Rows and columns" shown={<Rows3Icon />}>
      {controller.frozenPanes ? <DropdownMenuItem onClick={() => controller.unfreezePanes()}>Unfreeze</DropdownMenuItem> : <DropdownMenuItem onClick={() => controller.freezePanes()}>Freeze up to here</DropdownMenuItem>}
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => grid.sort(false)}>Sort A to Z</DropdownMenuItem><DropdownMenuItem onClick={() => grid.sort(true)}>Sort Z to A</DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => grid.take("row")}>Delete rows</DropdownMenuItem><DropdownMenuItem onClick={() => grid.take("column")}>Delete columns</DropdownMenuItem>
    </ToolMenu>
    <ToolMenu label="Sum" shown={<SigmaIcon />}>{sums.map(([label, formula]) => <DropdownMenuItem key={formula} onClick={() => grid.sum(formula)}>{label}</DropdownMenuItem>)}</ToolMenu>
  </>;
}

/** The name of the cell, and what stands in it as somebody typed it. */
export function FormulaBar({ grid, controller, mayChange }: Props & { mayChange: boolean }) {
  const range = grid.selection, cell = range?.from, stands = cell ? grid.typedText(cell) : "";
  const [text, setText] = useState<string>(), [place, setPlace] = useState<string>(), leaves = useRef(false);
  const name = range ? nameOfRange(range) : "";
  const back = () => document.querySelector<HTMLElement>("[role=grid]")?.focus();
  const save = () => { if (text !== undefined && cell && text !== stands) grid.type(cell, text); setText(undefined); };
  return <div className="flex h-9 shrink-0 items-center border-b bg-background text-sm">
    <input aria-label="Cell" value={place ?? name} onFocus={event => { setPlace(name); const { target } = event; requestAnimationFrame(() => target.select()); }} onBlur={() => setPlace(undefined)} onChange={event => setPlace(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape") back(); if (event.key === "Enter") { grid.go(event.currentTarget.value); back(); } }} className="h-full w-20 shrink-0 bg-transparent px-3 text-center tabular-nums outline-none md:w-24" />
    <span className="h-5 w-px bg-border" />
    <FunctionSquareIcon aria-hidden className="mx-2 size-4 shrink-0 text-muted-foreground" />
    <input aria-label="Formula" value={text ?? stands} readOnly={!mayChange} spellCheck={false} onChange={event => setText(event.target.value)} onBlur={() => { if (leaves.current) setText(undefined); else save(); leaves.current = false; }}
      onKeyDown={event => { if (event.nativeEvent.isComposing) return; if (event.key === "Escape") { leaves.current = true; back(); } else if (event.key === "Enter") { event.preventDefault(); back(); if (cell) grid.select({ from: { ...cell, row: cell.row + 1 }, to: { ...cell, row: cell.row + 1 } }); } }}
      className="h-full min-w-0 flex-1 bg-transparent pr-2 font-mono text-[13px] outline-none" />
  </div>;
}

function Find({ grid, controller, onClose }: Props & { onClose: () => void }) {
  const [text, setText] = useState(""), [at, setAt] = useState(-1), found = text.trim() ? grid.find(text.trim()) : [];
  const go = (next: number) => { const place = found.length ? (next + found.length) % found.length : 0; setAt(place); const cell = found[place]; if (cell) { grid.select({ from: cell, to: cell }, true); } };
  return <FindBar place={controller.activeSheet?.name ?? "this sheet"} text={text} count={found.length} at={at} onText={text => { setText(text); setAt(-1); }} onStep={step => go(at < 0 && step < 0 ? found.length - 1 : at + step)} onClose={onClose} />;
}

/** The sheets, and what the marked numbers come to. */
export function SheetTabs({ grid, controller, mayChange }: Props & { mayChange: boolean }) {
  const [naming, setNaming] = useState<string>(), { sheets, activeSheetIndex } = controller, sums = grid.sums();
  const rename = (from: string, to: string) => { setNaming(undefined); if (to.trim() && to.trim() !== from) grid.do([{ sheet: from, rename: to.trim() }]); };
  return <div className="flex h-9 shrink-0 items-stretch border-t bg-background text-sm">
    <div role="tablist" aria-label="Sheets" className="no-scrollbar flex min-w-0 items-stretch overflow-x-auto">
      {sheets.map(({ name }, at) => {
        const isOpen = at === activeSheetIndex, look = cn("flex max-w-52 shrink-0 items-center gap-1 border-r px-3 text-muted-foreground", isOpen && "bg-muted font-medium text-foreground");
        if (naming === name) return <input key={name} autoFocus aria-label="Name of the sheet" defaultValue={name} maxLength={31} onFocus={event => event.target.select()} onBlur={event => rename(name, event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") setNaming(undefined); }} className="w-32 shrink-0 border-r bg-transparent px-3 outline-none" />;
        return isOpen && mayChange ? <DropdownMenu key={name}>
          <DropdownMenuTrigger render={<button type="button" role="tab" aria-selected onDoubleClick={() => setNaming(name)} className={look} />}><span className="truncate">{name}</span><ChevronDownIcon className="size-3.5 shrink-0 opacity-60" /></DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start"><DropdownMenuItem onClick={() => setTimeout(() => setNaming(name), 50)}>Rename</DropdownMenuItem><DropdownMenuItem variant="destructive" disabled={sheets.length === 1} onClick={() => grid.do([{ sheet: name, remove: true }])}>Delete</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu> : <button key={name} type="button" role="tab" aria-selected={isOpen} onClick={() => controller.setActiveSheetIndex(at)} className={look}><span className="truncate">{name}</span></button>;
      })}
    </div>
    {mayChange && <Button type="button" variant="ghost" size="icon" aria-label="Add a sheet" title="Add a sheet" onClick={() => grid.addSheet()} className="shrink-0 text-muted-foreground"><PlusIcon /></Button>}
    {sums && <p className="ml-auto flex shrink-0 items-center gap-3 px-3 text-xs text-muted-foreground tabular-nums">{sums.map(([label, value]) => <span key={label} className="first:hidden sm:first:inline">{label} {value}</span>)}</p>}
  </div>;
}
