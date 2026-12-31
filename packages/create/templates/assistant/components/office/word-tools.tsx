"use client";

import { DocxEditor, useDocumentOutline, useDocumentSearch, useDocxEditor, useEditorCommand, useEditorState, useEditorValueCommand, useFontFamily, useHyperlinkPopup, usePageSetup, usePaneRequest, useParagraphStyle, useSelectedShape, useWatermark, useZoom, type ChromeSlotId } from "@docx-editor.dev/react";
import { BaselineIcon, ChartColumnIcon, HighlighterIcon, ImageIcon, PaintBucketIcon, PanelLeftIcon, PlusIcon, SearchIcon, SquareIcon, TableIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuCheckboxItem, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { asPicture, pickFiles } from "@/lib/pictures";
import { cn } from "@/lib/utils";
import { AlignMenu, Lists, Marks, MoreText, SlotItem, Steps, type Side } from "./text-tools";
import { FindBar, FontMenu, InkMenu, keys, SidePanel, SizeMenu, TableSizes, Tool, Toolbar, ToolGap, ToolMenu, useFindKey, ZoomMenu, type Ink } from "./toolbar";

/** The marker colors that a Word file knows. It has no others. */
const markers: Ink[] = [["yellow", "#ffff00"], ["green", "#00ff00"], ["cyan", "#00ffff"], ["magenta", "#ff00ff"], ["red", "#ff0000"], ["blue", "#0000ff"], ["darkYellow", "#808000"], ["darkGreen", "#008000"], ["darkCyan", "#008080"], ["darkMagenta", "#800080"], ["darkRed", "#800000"], ["darkBlue", "#000080"], ["lightGray", "#c0c0c0"], ["darkGray", "#808080"], ["black", "#000000"]].map(([value, hex]) => ({ value: value!, hex: hex! }));
export const charts = [["Columns", "columnClustered"], ["Bars", "barClustered"], ["Lines", "lineMarkers"], ["Area", "area"], ["Pie", "pie"], ["Ring", "doughnut"]] as const;
const table = { above: { type: "insertRow", where: "above" }, below: { type: "insertRow", where: "below" }, left: { type: "insertColumn", where: "left" }, right: { type: "insertColumn", where: "right" }, dropRow: { type: "deleteRow" }, dropColumn: { type: "deleteColumn" }, drop: { type: "deleteTable" } } as const;
const wraps = [["In the line", "inline"], ["Text around it", "square"], ["Text above and below", "topAndBottom"], ["Behind the text", "behind"], ["Over the text", "inFront"]] as const;

/** The styles that people look for, in Pebble's words. A file from elsewhere can have dozens more. */
const known: Record<string, string> = { normal: "Text", title: "Title", subtitle: "Subtitle", "heading 1": "Heading 1", "heading 2": "Heading 2", "heading 3": "Heading 3", "heading 4": "Heading 4", quote: "Quote", caption: "Caption" };
const nameOf = (name: string) => known[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1);

type Asked = "watermark" | "paragraph" | "size" | "describe" | "split" | undefined;

export function WordTools({ mayChange, panel, onPanel }: { mayChange: boolean; panel: boolean; onPanel: () => void }) {
  const editor = useDocxEditor(), [finding, setFinding] = useState(false), [dialog, setDialog] = useState<Asked>(), { zoom, isFit, auto, setZoom } = useZoom();
  useFindKey(() => setFinding(true));
  const back = () => { editor?.focus(); }, close = () => setDialog(undefined);
  if (finding) return <Find mayChange={mayChange} onClose={() => { setFinding(false); back(); }} />;
  return <>
    <Toolbar label="Word tools" back={back} end={<Tool label="Find" keys={keys("Mod+F")} onClick={() => setFinding(true)}><SearchIcon /></Tool>}>
      <Tool label="Headings" on={panel} onClick={onPanel}><PanelLeftIcon /></Tool>
      {mayChange && <><ToolGap /><TextTools onDialog={setDialog} /><Things onDialog={setDialog} /></>}
      <span className="flex-1" />
      <ZoomMenu zoom={zoom} fits={isFit} onPick={setZoom}><DropdownMenuCheckboxItem closeOnClick checked={isFit} onClick={auto}>Fit width</DropdownMenuCheckboxItem></ZoomMenu>
    </Toolbar>
    <DocxEditor.ParagraphDialog open={dialog === "paragraph"} onClose={close} />
    <DocxEditor.ImagePropertiesDialog open={dialog === "size"} onClose={close} />
    <DocxEditor.SplitCellDialog open={dialog === "split"} onClose={close} />
    {dialog === "watermark" && <Watermark onClose={close} back={back} />}
    {dialog === "describe" && <Describe onClose={close} back={back} />}
  </>;
}

function TextTools({ onDialog }: { onDialog: (dialog: Asked) => void }) {
  const look = useEditorState(({ formatting }) => formatting), style = useParagraphStyle(), font = useFontFamily(), size = useEditorValueCommand("font.size"), color = useEditorValueCommand("text.color"), marker = useEditorValueCommand("text.highlight"), lines = useEditorValueCommand("list.lineSpacing");
  const left = useEditorCommand("alignment.left"), center = useEditorCommand("alignment.center"), right = useEditorCommand("alignment.right"), justify = useEditorCommand("alignment.justify"), side: Side = look?.alignment === "both" ? "justify" : look?.alignment ?? "left";
  const now = style.options.find(({ styleId }) => styleId === style.value), order = Object.keys(known), place = (name: string) => order.indexOf(name.toLowerCase());
  const usual = style.options.filter(({ name }) => place(name) >= 0).sort((a, b) => place(a.name) - place(b.name)), rest = style.options.filter(({ name }) => place(name) < 0), hex = look?.color?.kind === "hex" ? `#${look.color.value.replace("#", "")}` : undefined;
  const line = ({ styleId, name, preview }: (typeof style.options)[number]) => <DropdownMenuCheckboxItem closeOnClick key={styleId} checked={styleId === style.value} onClick={() => style.setValue(styleId)}
    style={{ fontFamily: preview.fontFamily ? `"${preview.fontFamily}"` : undefined, fontSize: Math.min(20, Math.max(14, (preview.fontSizePt ?? 11) * 1.1)), fontWeight: preview.bold ? 600 : undefined, fontStyle: preview.italic ? "italic" : undefined }}>{nameOf(name)}</DropdownMenuCheckboxItem>;
  return <>
    <Steps undo={useEditorCommand("history.undo")} redo={useEditorCommand("history.redo")} />
    <ToolMenu label="Style" disabled={!style.isEnabled} popup="min-w-48" shown={<span className="w-20 truncate text-left">{now ? nameOf(now.name) : "Text"}</span>}>
      {usual.map(line)}
      {rest.length > 0 && usual.length > 0 ? <Sub name="More">{rest.map(line)}</Sub> : rest.map(line)}
    </ToolMenu>
    <FontMenu font={font.value} fonts={font.options} disabled={!font.isEnabled} onPick={font.setValue} />
    <SizeMenu size={look?.fontSizePt} disabled={!size.isEnabled} onPick={points => size.execute(Math.round(points * 2))} />
    <ToolGap />
    <Marks bold={useEditorCommand("text.bold")} italic={useEditorCommand("text.italic")} underline={useEditorCommand("text.underline")} />
    <InkMenu label="Text color" icon={<BaselineIcon />} disabled={!color.isEnabled} ink={hex} first={useThemeInks()} onPick={ink => color.execute(!ink ? "auto" : ink.startsWith("#") ? ink.slice(1).toUpperCase() : ink)} />
    <InkMenu label="Marker" icon={<HighlighterIcon />} disabled={!marker.isEnabled} ink={look?.highlight} all={markers} none="No marker" onPick={ink => marker.execute(ink ?? "none")} />
    <MoreText strike={useEditorCommand("text.strike")} superscript={useEditorCommand("script.super")} subscript={useEditorCommand("script.sub")} copy={useEditorCommand("format.painter")} clear={useEditorCommand("format.clear")} />
    <ToolGap />
    <AlignMenu side={side} disabled={!left.isEnabled} onSide={to => { ({ left, center, right, justify })[to].execute(); }} spacing={{ value: look?.lineSpacing?.rule === "multiple" ? look.lineSpacing.value : undefined, onPick: lines.execute }}><DropdownMenuItem onClick={() => onDialog("paragraph")}>More…</DropdownMenuItem></AlignMenu>
    <Lists bullets={useEditorCommand("list.bullet")} numbers={useEditorCommand("list.numbered")} less={useEditorCommand("list.outdent")} more={useEditorCommand("list.indent")} />
  </>;
}

/** The document's own colors come first: they change with it. */
function useThemeInks(): Ink[] {
  const editor = useDocxEditor(), loading = useEditorState(({ isLoading }) => isLoading);
  return loading || !editor ? [] : editor.getDocumentThemeColors().filter(({ slot }) => /^accent[1-6]$/u.test(slot)).map(({ slot, hex }) => ({ value: slot, hex: `#${hex.replace("#", "")}` }));
}

const Item = ({ slot, children }: { slot: ChromeSlotId; children: ReactNode }) => <SlotItem slot={useEditorCommand(slot)}>{children}</SlotItem>;
const Step = ({ of, children }: { of: keyof typeof table; children: ReactNode }) => <SlotItem slot={{ ...useEditorCommand(table[of]), isActive: false }}>{children}</SlotItem>;
const Sub = ({ name, children }: { name: string; children: ReactNode }) => <DropdownMenuSub><DropdownMenuSubTrigger>{name}</DropdownMenuSubTrigger><DropdownMenuSubContent>{children}</DropdownMenuSubContent></DropdownMenuSub>;

/** Insert, and what the marked thing can do. */
function Things({ onDialog }: { onDialog: (dialog: Asked) => void }) {
  const editor = useDocxEditor(), link = useHyperlinkPopup(), chart = useEditorValueCommand("insert.chart"), wrap = useEditorValueCommand("image.wrap");
  const at = useEditorState(({ table, image, chart }) => ({ table: Boolean(table), picture: Boolean(image) && !chart, chart: Boolean(chart) }), (a, b) => a.table === b.table && a.picture === b.picture && a.chart === b.chart);
  const contents = useEditorState(({ tocContext }) => Boolean(tocContext)), box = useSelectedShape().format !== null;
  const put = async () => {
    const [file] = await pickFiles("image/*");
    if (!file || !editor) return;
    const picture = await asPicture(file), { width, height } = await createImageBitmap(picture), fits = Math.min(0.75, 450 / width, 600 / height);
    await editor.executeImageCommand({ type: "insertImage", data: new Uint8Array(await picture.arrayBuffer()), mime: picture.type as "image/png", widthPoints: width * fits, heightPoints: height * fits });
  };
  // At the bottom of every page, or where the person writes in a header or a footer.
  const number = () => {
    if (!editor) return;
    if (!editor.getHeaderFooterState()?.editing) {
      editor.exec({ type: "editHeaderFooter", position: "footer" });
      editor.exec({ type: "selectAll" });
      const there = editor.query({ type: "selectedText" }).trim(), end = editor.getSelectionRange()?.head;
      if (end) editor.exec({ type: "setSelection", range: { anchor: end, head: end } });
      if (/(?:^|\s)\d+(?:\s|$)/u.test(there)) return;
      if (there) editor.exec({ type: "splitParagraph" });
      editor.exec({ type: "setAlignment", align: "center" });
    }
    editor.exec({ type: "insertPageField", field: "PAGE" });
  };
  /** With the gray lines of our other tables. The editor makes them black. */
  const addTable = (rows: number, cols: number) => {
    if (!editor?.exec({ type: "insertTable", rows, cols }).ok) return;
    const first = editor.getSelectionRange()?.head;
    editor.exec({ type: "selectTableRegion", region: "table" });
    editor.exec({ type: "setTableBorders", scope: "all", spec: thin });
    if (first) editor.exec({ type: "setSelection", range: { anchor: first, head: first } });
  };
  return <>
    <ToolGap />
    <ToolMenu label="Insert" popup="min-w-52" shown={<span className="flex items-center gap-1.5"><PlusIcon />Insert</span>}>
      <DropdownMenuItem onClick={() => void put()}>Picture</DropdownMenuItem>
      <Sub name="Table"><TableSizes onPick={addTable} /></Sub>
      <Sub name="Chart">{charts.map(([name, kind]) => <DropdownMenuItem key={kind} disabled={!chart.isEnabled} onClick={() => chart.execute(kind)}>{name}</DropdownMenuItem>)}</Sub>
      <DropdownMenuItem onClick={() => setTimeout(link.openAtCaret, 50)}>Link</DropdownMenuItem>
      <Item slot="insert.textBox">Text box</Item>
      <DropdownMenuSeparator />
      <Item slot="insert.footnote">Footnote</Item><Item slot="insert.endnote">Endnote</Item><Item slot="insert.bookmark">Bookmark</Item>
      <Item slot={contents ? "insert.refreshToc" : "insert.toc"}>{contents ? "Update the contents" : "Table of contents"}</Item>
      <DropdownMenuSeparator />
      <DropdownMenuGroup><DropdownMenuLabel>Page</DropdownMenuLabel>
        <Item slot="insert.pageBreak">New page</Item><Item slot="insert.sectionBreakNextPage">New section</Item>
        <Item slot="insert.header">Header</Item><Item slot="insert.footer">Footer</Item><DropdownMenuItem onClick={number}>Page numbers</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onDialog("watermark")}>Watermark</DropdownMenuItem>
        <PageShape />
      </DropdownMenuGroup>
    </ToolMenu>
    {at.table && <TableMenu onDialog={onDialog} />}
    {at.picture && <ToolMenu on label={box ? "Box" : "Picture"} shown={box ? <SquareIcon /> : <ImageIcon />}>
      {wraps.map(([name, value]) => <DropdownMenuCheckboxItem closeOnClick key={value} checked={wrap.value === value} disabled={!wrap.isEnabled} onClick={() => wrap.execute(value)}>{name}</DropdownMenuCheckboxItem>)}
      <DropdownMenuSeparator />
      {box && <Item slot="image.formatShape">Colors and line</Item>}<DropdownMenuItem onClick={() => onDialog("size")}>Size and place</DropdownMenuItem><DropdownMenuItem onClick={() => onDialog("describe")}>Describe it</DropdownMenuItem>
    </ToolMenu>}
    {at.chart && <ToolMenu on label="Chart" shown={<ChartColumnIcon />}><Item slot="image.editChart">Change the chart</Item><DropdownMenuItem onClick={() => onDialog("size")}>Size and place</DropdownMenuItem><DropdownMenuItem onClick={() => onDialog("describe")}>Describe it</DropdownMenuItem></ToolMenu>}
  </>;
}

/** Word counts in twentieths of a point. */
const papers = [["A4", 11906, 16838], ["A5", 8391, 11906], ["Letter", 12240, 15840], ["Legal", 12240, 20160]] as const, margins = [["Narrow", 720], ["Normal", 1440], ["Wide", 2160]] as const;
function PageShape() {
  const { pageSetup: now, isEnabled, apply } = usePageSetup(), near = (a = 0, b = 0) => Math.abs(a - b) < 30, wide = now?.orientation === "landscape", short = Math.min(now?.pageWidthTwips ?? 0, now?.pageHeightTwips ?? 0), long = Math.max(now?.pageWidthTwips ?? 0, now?.pageHeightTwips ?? 0);
  const turn = (width: number, height: number, wide: boolean) => () => { apply({ pageWidthTwips: wide ? height : width, pageHeightTwips: wide ? width : height, orientation: wide ? "landscape" : "portrait" }); };
  return <>
    <Sub name="Paper">
      {papers.map(([name, width, height]) => <DropdownMenuCheckboxItem closeOnClick key={name} disabled={!isEnabled} checked={near(short, width) && near(long, height)} onClick={turn(width, height, wide)}>{name}</DropdownMenuCheckboxItem>)}
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem closeOnClick disabled={!isEnabled} checked={!wide} onClick={turn(short, long, false)}>Upright</DropdownMenuCheckboxItem><DropdownMenuCheckboxItem closeOnClick disabled={!isEnabled} checked={wide} onClick={turn(short, long, true)}>Sideways</DropdownMenuCheckboxItem>
    </Sub>
    <Sub name="Margins">{margins.map(([name, all]) => <DropdownMenuCheckboxItem closeOnClick key={name} disabled={!isEnabled} checked={Object.values(now?.marginsTwips ?? {}).every(each => near(each, all))} onClick={() => { apply({ marginTopTwips: all, marginRightTwips: all, marginBottomTwips: all, marginLeftTwips: all }); }}>{name}</DropdownMenuCheckboxItem>)}</Sub>
  </>;
}

type Closing = { onClose: () => void; back: () => void };
function Watermark(closing: Closing) {
  const { watermark, apply } = useWatermark();
  return <TextDialog {...closing} title="Watermark" example="Draft" text={watermark?.text} onSave={text => { apply(text ? { text, color: "BFC3C9", transparency: 0.5, layout: "diagonal" } : null); }} />;
}
/** For people who can't see the picture. */
function Describe(closing: Closing) {
  const { value, execute } = useEditorValueCommand("image.altText");
  return <TextDialog {...closing} title="Describe it" example="Our shop from the street" text={value ?? undefined} onSave={text => { execute(text); }} />;
}
function TextDialog({ title, example, text: before = "", onSave, onClose, back }: Closing & { title: string; example: string; text?: string; onSave: (text: string) => void }) {
  const [text, setText] = useState(before), save = (text: string) => { onSave(text.trim()); onClose(); };
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}><DialogContent finalFocus={() => { back(); return false; }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
    <form className="contents" onSubmit={event => { event.preventDefault(); save(text); }}>
      <Input autoFocus aria-label={title} placeholder={example} value={text} onChange={({ target }) => setText(target.value)} />
      <DialogFooter>{before && <Button type="button" variant="ghost" onClick={() => save("")}>Remove</Button>}<Button type="submit" disabled={!text.trim()}>Save</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>;
}

const thin = { style: "single", size: 4, color: { kind: "hex", value: "C4C4CA" } } as const;
const lines = [["All", "all"], ["Outside", "outside"], ["Inside", "inside"], ["Top", "top"], ["Bottom", "bottom"]] as const;
function TableMenu({ onDialog }: { onDialog: (dialog: Asked) => void }) {
  const editor = useDocxEditor(), split = useEditorCommand("table.splitCell"), run = (command: Parameters<NonNullable<typeof editor>["exec"]>[0]) => editor?.exec(command), ink = (hex: string) => ({ kind: "hex" as const, value: hex.slice(1).toUpperCase() });
  return <>
    <ToolMenu on label="Table" shown={<TableIcon />}>
      <Step of="above">Row above</Step><Step of="below">Row below</Step><Step of="left">Column left</Step><Step of="right">Column right</Step>
      <DropdownMenuSeparator />
      <Item slot="table.headerRow">First row on every page</Item><Item slot="table.mergeCells">Merge cells</Item><DropdownMenuItem disabled={!split.isEnabled} onClick={() => onDialog("split")}>Split cell</DropdownMenuItem>
      <Sub name="Lines">{lines.map(([name, scope]) => <DropdownMenuItem key={scope} onClick={() => run({ type: "setTableBorders", scope, spec: thin })}>{name}</DropdownMenuItem>)}<DropdownMenuItem onClick={() => run({ type: "setTableBorders", scope: "none", target: "all" })}>None</DropdownMenuItem></Sub>
      <Sub name="Text in the cell">{(["top", "center", "bottom"] as const).map(alignment => <DropdownMenuItem key={alignment} onClick={() => run({ type: "setTableCellVerticalAlignment", alignment })}>{{ top: "Top", center: "Middle", bottom: "Bottom" }[alignment]}</DropdownMenuItem>)}</Sub>
      <DropdownMenuSeparator />
      <Step of="dropRow">Delete row</Step><Step of="dropColumn">Delete column</Step><Step of="drop">Delete table</Step>
    </ToolMenu>
    <InkMenu label="Fill color" icon={<PaintBucketIcon />} none="No fill" onPick={hex => run({ type: "setCellFill", color: hex ? ink(hex) : null })} />
  </>;
}

function Find({ mayChange, onClose }: { mayChange: boolean; onClose: () => void }) {
  const { query, setQuery, matches, activeIndex, next, previous, replace, replaceAll, clear, isPending } = useDocumentSearch();
  return <FindBar place="this document" text={query} count={matches.length} at={activeIndex} busy={isPending} onText={setQuery} onStep={step => { if (step > 0) next(); else previous(); }} onClose={() => { clear(); onClose(); }} replace={mayChange ? { one: text => { replace(text); }, all: text => { replaceAll(text); } } : undefined} />;
}

/** A chart's numbers, or the colors and lines of a shape. It opens from the tools and from the menu of a right click. */
export function Details({ narrow }: { narrow: boolean }) {
  const [pane, setPane] = useState<"chart" | "shape">(), chart = useEditorState(({ chart }) => Boolean(chart)), { format: shape } = useSelectedShape();
  usePaneRequest(({ pane }) => setPane(pane), { panes: ["chart", "shape"] });
  if (!pane || !(pane === "chart" ? chart : shape)) return null;
  const name = pane === "chart" ? "Chart" : "Shape";
  return <aside aria-label={name} className={cn("flex w-72 shrink-0 flex-col overflow-y-auto border-l bg-background", narrow && "absolute inset-y-0 right-0 z-20 shadow-lg")}>
    <div className="flex h-11 shrink-0 items-center justify-between pr-2 pl-4 text-sm font-medium">{name}<Tool label="Close" onClick={() => setPane(undefined)}><XIcon /></Tool></div>
    <div className="docx-editor docx-chart-pane office-word-details"><DocxEditor.PaneSections pane={pane} /></div>
  </aside>;
}

/** The headings, to go from one to the other. */
export function Headings({ narrow, onClose }: { narrow: boolean; onClose: () => void }) {
  const { items, selectedBlockId, goTo, isEmpty } = useDocumentOutline();
  return <SidePanel label="Headings" narrow={narrow}>
    {isEmpty && <p className="px-2 py-1.5 text-sm text-muted-foreground">No headings yet</p>}
    {items.map(({ heading: { blockId, text }, depth }) => <button key={blockId} type="button" aria-current={blockId === selectedBlockId || undefined} onClick={() => { goTo(blockId); if (narrow) onClose(); }} style={{ paddingLeft: `${0.5 + depth * 0.75}rem` }}
      className="block w-full truncate rounded-md py-1.5 pr-2 text-left text-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:bg-muted aria-current:bg-muted aria-current:text-foreground">{text || "Empty heading"}</button>)}
  </SidePanel>;
}
