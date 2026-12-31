"use client";

import { useDocumentSearch, useEditorCommand, useEditorDialog, useEditorState, useEditorValueCommand, useFontFamily, useHyperlinkPopup, useNotesPane, usePptxEditor, useSlideshow, useZoom, type ChromeSlotId, type EditorSnapshot } from "@pptx-editor.dev/react";
import {
  AlignCenterHorizontalIcon, AlignCenterVerticalIcon, AlignEndHorizontalIcon, AlignEndVerticalIcon, AlignHorizontalSpaceAroundIcon, AlignStartHorizontalIcon, AlignStartVerticalIcon, AlignVerticalSpaceAroundIcon, ArrowBigRightIcon, ArrowRightIcon, BaselineIcon, ChartColumnIcon, CircleIcon, CloudIcon, CornerDownRightIcon,
  DiamondIcon, FlipHorizontalIcon, FlipVerticalIcon, HeartIcon, HexagonIcon, HighlighterIcon, ImageIcon, LayersIcon, LayoutTemplateIcon, MessageSquareIcon, MinusIcon, NotebookPenIcon, PaintBucketIcon, PanelLeftIcon, PenLineIcon, PlayIcon, PlusIcon, RotateCcwIcon, RotateCwIcon, SearchIcon, SplineIcon, SquareIcon, SquircleIcon,
  StarIcon, TableIcon, TriangleIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { DropdownMenuCheckboxItem, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { asPicture, pickFiles } from "@/lib/pictures";
import { AlignMenu, Lists, Marks, MoreText, SlotItem, Steps, type Side } from "./text-tools";
import { FindBar, FontMenu, IconRow, InkMenu, keys, SizeMenu, TableSizes, Tool, Toolbar, ToolGap, ToolMenu, useFindKey, ZoomMenu, type Ink } from "./toolbar";

const charts = [["Columns", "columnClustered"], ["Bars", "barClustered"], ["Lines", "lineMarkers"], ["Area", "area"], ["Pie", "pie"], ["Ring", "doughnut"]] as const;
const shapes = [["Rectangle", "rect", SquareIcon], ["Round rectangle", "roundRect", SquircleIcon], ["Circle", "ellipse", CircleIcon], ["Triangle", "triangle", TriangleIcon], ["Diamond", "diamond", DiamondIcon], ["Hexagon", "hexagon", HexagonIcon], ["Block arrow", "rightArrow", ArrowBigRightIcon], ["Speech bubble", "wedgeRoundRectCallout", MessageSquareIcon], ["Star", "star5", StarIcon], ["Heart", "heart", HeartIcon], ["Cloud", "cloud", CloudIcon]] as const;
const strokes = [["Line", "line", MinusIcon], ["Arrow", "arrow", ArrowRightIcon], ["Corner", "elbow", CornerDownRightIcon], ["Curve", "curved", SplineIcon]] as const;
const sides = { l: "left", ctr: "center", r: "right", just: "justify" } as const, sideNames = { left: "l", center: "ctr", right: "r", justify: "just" } as const;

/** What is marked: text, one or more things, or nothing but the slide. */
const kindOf = ({ selection, image, chart, table, diagram }: EditorSnapshot) => table ? "table" : chart ? "chart" : image ? "picture" : diagram ? "diagram" : selection.kind === "none" ? "slide" : "shape";
type Mode = "chart" | "shape" | undefined;

export function SlidesTools({ mayChange, narrow, panel, onPanel, onDetails }: { mayChange: boolean; narrow: boolean; panel: boolean; onPanel: () => void; onDetails: (mode: Mode) => void }) {
  const editor = usePptxEditor(), [finding, setFinding] = useState(false), { zoom, isFit, fit, setZoom } = useZoom(), { start } = useSlideshow(), notes = useNotesPane(), kind = useEditorState(kindOf), undo = useSlot("history.undo"), redo = useSlot("history.redo");
  useFindKey(() => setFinding(true));
  const back = () => { editor?.focus(); };
  if (finding) return <Find mayChange={mayChange} onClose={() => { setFinding(false); back(); }} />;
  return <Toolbar label="Slide tools" back={back} end={<><Tool label="Present" onClick={() => start("current")}><PlayIcon /></Tool><Tool label="Find" keys={keys("Mod+F")} onClick={() => setFinding(true)}><SearchIcon /></Tool></>}>
    <Tool label="Slides" on={panel} onClick={onPanel}><PanelLeftIcon /></Tool>
    {mayChange && <>
      <ToolGap />
      <Steps {...{ undo, redo }} />
      {/* On a phone the first tools in sight are the ones that can be used. */}
      {(!narrow || kind !== "slide") && <TextTools />}
      <Insert />
      {kind === "slide" ? <SlideLook /> : <ThingLook kind={kind} onDetails={onDetails} />}
    </>}
    <span className="flex-1" />
    <Tool label="Notes" on={notes.open} onClick={notes.toggle}><NotebookPenIcon /></Tool>
    <ZoomMenu zoom={zoom} fits={isFit} onPick={setZoom}><DropdownMenuCheckboxItem closeOnClick checked={isFit} onClick={fit}>Fit</DropdownMenuCheckboxItem></ZoomMenu>
  </Toolbar>;
}

/** A tool by its name in the editor. */
function useSlot(slot: ChromeSlotId, value?: unknown) {
  const { execute, isActive, isEnabled } = useEditorCommand(slot);
  return { execute: () => execute(value), isActive, isEnabled };
}
const Item = ({ slot, value, children }: { slot: ChromeSlotId; value?: unknown; children: ReactNode }) => <SlotItem slot={useSlot(slot, value)}>{children}</SlotItem>;
const Sub = ({ name, children }: { name: string; children: ReactNode }) => <DropdownMenuSub><DropdownMenuSubTrigger>{name}</DropdownMenuSubTrigger><DropdownMenuSubContent>{children}</DropdownMenuSubContent></DropdownMenuSub>;

/** The deck's own colors come first: they change with its design. */
const useDeckInks = (): Ink[] => useEditorState(({ themeColors }) => themeColors)?.[0]?.filter(({ slot }) => slot.startsWith("accent")).map(({ slot, color }) => ({ value: slot, hex: color })) ?? [];
const asChoice = (ink?: string) => ink === undefined ? null : ink.startsWith("#") ? ink : { theme: ink as "accent1" };
const inkOf = (color: unknown) => typeof color === "string" && /^#[\da-f]{6}$/iu.test(color) ? color : undefined;

function TextTools() {
  const look = useEditorState(({ format }) => format), font = useFontFamily(), size = useEditorValueCommand("font.size"), color = useEditorValueCommand("text.color"), marker = useEditorValueCommand("text.highlight"), align = useEditorValueCommand("paragraph.align"), place = useEditorValueCommand("paragraph.valign"), lines = useEditorValueCommand("list.lineSpacing");
  const inks = useDeckInks(), points = look?.fontSize ?? look?.renderedFontSize ?? undefined;
  return <>
    <FontMenu font={font.isEnabled ? font.value : "Font"} fonts={font.options} disabled={!font.isEnabled} onPick={font.setValue} />
    <SizeMenu size={points && Math.round(points * 10) / 10} disabled={!size.isEnabled} onPick={size.execute} />
    <ToolGap />
    <Marks bold={useSlot("text.bold")} italic={useSlot("text.italic")} underline={useSlot("text.underline")} />
    <InkMenu label="Text color" icon={<BaselineIcon />} disabled={!color.isEnabled} ink={inkOf(look?.color)} first={inks} onPick={ink => color.execute(asChoice(ink))} />
    <InkMenu label="Marker" icon={<HighlighterIcon />} disabled={!marker.isEnabled} none="No marker" onPick={ink => marker.execute(asChoice(ink))} />
    <MoreText strike={useSlot("text.strike")} superscript={useSlot("script.super")} subscript={useSlot("script.sub")} copy={useSlot("format.painter")} clear={useSlot("format.clear")} />
    <ToolGap />
    <AlignMenu side={sides[look?.align ?? "l"] as Side} disabled={!align.isEnabled} onSide={side => align.execute(sideNames[side])} spacing={{ value: lines.value, onPick: lines.execute }}>
      <DropdownMenuGroup><DropdownMenuLabel>In the box</DropdownMenuLabel>{([["Top", "t"], ["Middle", "ctr"], ["Bottom", "b"]] as const).map(([name, value]) => <DropdownMenuCheckboxItem closeOnClick key={value} disabled={!place.isEnabled} checked={(look?.verticalAlign ?? "t") === value} onClick={() => place.execute(value)}>{name}</DropdownMenuCheckboxItem>)}</DropdownMenuGroup>
    </AlignMenu>
    <Lists bullets={useSlot("list.bullet")} numbers={useSlot("list.numbered")} less={useSlot("list.outdent")} more={useSlot("list.indent")} />
    <ToolGap />
  </>;
}

/** The layouts of the deck, each as a small picture of a new slide. */
export function Layouts({ now, onPick }: { now?: string; onPick: (id: string) => void }) {
  const layouts = useEditorState(({ layouts }) => layouts), editor = usePptxEditor();
  return <div className="grid grid-cols-2 gap-1">{layouts?.map(({ id, name }) => <DropdownMenuItem key={id} aria-current={id === now || undefined} onClick={() => onPick(id)} className="w-36 flex-col items-stretch gap-1 p-1.5 text-xs">
    <span ref={box => { if (box && !box.firstChild) editor?.renderLayoutThumbnail(id, box); }} className="block aspect-video overflow-hidden rounded-sm bg-white ring-1 ring-foreground/10 in-aria-current:ring-2 in-aria-current:ring-foreground [&_svg]:size-full!" /><span className="truncate text-center">{name}</span></DropdownMenuItem>)}</div>;
}

function Insert() {
  const editor = usePptxEditor(), link = useHyperlinkPopup(), add = useEditorValueCommand("slide.add"), shape = useEditorValueCommand("insert.shape"), line = useEditorValueCommand("insert.line"), chart = useEditorValueCommand("insert.chart"), linked = useSlot("text.link");
  const put = async () => {
    const [file] = await pickFiles("image/*");
    if (!file || !editor) return;
    const picture = await asPicture(file), { width, height } = await createImageBitmap(picture);
    editor.exec({ type: "insertImage", bytes: new Uint8Array(await picture.arrayBuffer()), mime: picture.type, width, height });
  };
  return <ToolMenu label="Insert" popup="min-w-44" shown={<span className="flex items-center gap-1.5"><PlusIcon />Insert</span>}>
    <Sub name="Slide"><Layouts onPick={add.execute} /></Sub>
    <DropdownMenuSeparator />
    <Item slot="insert.textBox">Text</Item>
    <DropdownMenuItem onClick={() => void put()}>Picture</DropdownMenuItem>
    <Sub name="Shape"><div className="grid grid-cols-[repeat(6,max-content)] gap-0.5">{shapes.map(([name, value, Icon]) => <DropdownMenuItem key={value} aria-label={name} title={name} disabled={!shape.isEnabled} onClick={() => shape.execute(value)} className="size-9 justify-center p-0 text-muted-foreground"><Icon className="size-5" /></DropdownMenuItem>)}</div>
      <DropdownMenuSeparator /><IconRow label="Line" choices={strokes.map(([label, value, Icon]) => ({ label, icon: <Icon className="size-5" />, disabled: !line.isEnabled, run: () => line.execute(value) }))} /></Sub>
    <Sub name="Table"><TableSizes onPick={(rows, cols) => editor?.exec({ type: "insertTable", rows, cols })} /></Sub>
    <Sub name="Chart">{charts.map(([name, kind]) => <DropdownMenuItem key={kind} disabled={!chart.isEnabled} onClick={() => chart.execute(kind)}>{name}</DropdownMenuItem>)}</Sub>
    <DropdownMenuItem disabled={!linked.isEnabled} onClick={() => setTimeout(() => link.open(), 50)}>Link</DropdownMenuItem>
    <Item slot="insert.equation">Formula</Item>
  </ToolMenu>;
}

/** With nothing marked, the tools are about the slide. */
function SlideLook() {
  const editor = usePptxEditor(), layout = useEditorValueCommand("slide.layout"), back = useEditorState(({ slideBackground }) => slideBackground), hidden = useSlot("slide.hide");
  return <>
    <ToolMenu label="Layout" shown={<LayoutTemplateIcon />}><Layouts now={layout.value ?? undefined} onPick={layout.execute} /><DropdownMenuSeparator /><Item slot="slide.reset">Back to the layout</Item><SlotItem slot={hidden}>Leave out when presenting</SlotItem></ToolMenu>
    <InkMenu label="Background" icon={<PaintBucketIcon />} none="As designed" first={useDeckInks()} ink={back.inherited ? undefined : inkOf(back.color)} onPick={ink => editor?.exec({ type: "setSlideBackground", background: ink ? { kind: "solid", color: asChoice(ink)! } : null })} />
  </>;
}

function ThingLook({ kind, onDetails }: { kind: ReturnType<typeof kindOf>; onDetails: (mode: Mode) => void }) {
  const editor = usePptxEditor(), inks = useDeckInks(), fill = useEditorValueCommand("shape.fill"), ink = useEditorValueCommand("shape.lineColor"), width = useEditorValueCommand("shape.lineWidth"), dash = useEditorValueCommand("shape.lineDash"), cell = useSlot("table.cellFill"), looks = useEditorState(({ geometry }) => geometry), describe = useEditorDialog("imageAltText");
  return <>
    {kind === "table" && <TableMenu />}
    {kind === "table" && <InkMenu label="Fill color" icon={<PaintBucketIcon />} none="No fill" first={inks} disabled={!cell.isEnabled} onPick={ink => editor?.exec({ type: "setCellFill", color: asChoice(ink) })} />}
    {kind === "chart" && <Tool label="Change the chart" onClick={() => onDetails("chart")}><ChartColumnIcon /></Tool>}
    {kind === "picture" && <ToolMenu on label="Picture" shown={<ImageIcon />}>
      <Item slot="image.crop">Crop</Item>
      <Sub name="Shape"><div className="grid grid-cols-[repeat(4,max-content)] gap-0.5">{shapes.slice(0, 8).map(([name, value, Icon]) => <DropdownMenuItem key={value} aria-label={name} title={name} onClick={() => editor?.exec({ type: "cropToShape", preset: value })} className="size-9 justify-center p-0 text-muted-foreground"><Icon className="size-5" /></DropdownMenuItem>)}</div></Sub>
      <Item slot="image.reset" value="picture">As it was</Item>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => describe.open()}>Describe it</DropdownMenuItem>
    </ToolMenu>}
    {(kind === "shape" || kind === "picture") && <>
      {kind === "shape" && <InkMenu label="Fill color" icon={<PaintBucketIcon />} none="No fill" first={inks} disabled={!fill.isEnabled} ink={inkOf(looks?.fill)} onPick={ink => fill.execute(asChoice(ink))} />}
      <InkMenu label="Line color" icon={<PenLineIcon />} none="No line" first={inks} disabled={!ink.isEnabled} ink={inkOf(looks?.lineColor)} onPick={color => ink.execute(asChoice(color))}>
        <Sub name="Width">{[0.5, 1, 1.5, 2, 3, 4.5, 6].map(points => <DropdownMenuItem key={points} disabled={!width.isEnabled} onClick={() => width.execute(points)}><span className="w-14 rounded-full bg-foreground" style={{ height: Math.max(1, points * 1.2) }} />{points}</DropdownMenuItem>)}</Sub>
        <Sub name="Dashes">{([["Solid", "solid"], ["Dots", "sysDot"], ["Dashes", "dash"], ["Long dashes", "lgDash"]] as const).map(([name, value]) => <DropdownMenuCheckboxItem closeOnClick key={value} checked={looks?.lineDash === value} disabled={!dash.isEnabled} onClick={() => dash.execute(value)}>{name}</DropdownMenuCheckboxItem>)}</Sub>
      </InkMenu>
    </>}
    <Arrange />
  </>;
}

function Arrange() {
  const align = useEditorCommand("arrange.align"), place = (label: string, icon: ReactNode, value: string) => ({ label, icon, disabled: !align.isEnabled, run: () => align.execute(value) }), turn = useEditorCommand("arrange.rotate"), rotate = (label: string, icon: ReactNode, value: string) => ({ label, icon, disabled: !turn.isEnabled, run: () => turn.execute(value) });
  return <ToolMenu label="Arrange" shown={<LayersIcon />}>
    <IconRow label="Align" choices={[place("Left", <AlignStartVerticalIcon />, "left"), place("Center", <AlignCenterVerticalIcon />, "center"), place("Right", <AlignEndVerticalIcon />, "right"), place("Spread sideways", <AlignHorizontalSpaceAroundIcon />, "distributeHorizontal")]} />
    <IconRow label="Align up and down" choices={[place("Top", <AlignStartHorizontalIcon />, "top"), place("Middle", <AlignCenterHorizontalIcon />, "middle"), place("Bottom", <AlignEndHorizontalIcon />, "bottom"), place("Spread up and down", <AlignVerticalSpaceAroundIcon />, "distributeVertical")]} />
    <IconRow label="Turn" choices={[rotate("Turn left", <RotateCcwIcon />, "left90"), rotate("Turn right", <RotateCwIcon />, "right90"), rotate("Mirror", <FlipHorizontalIcon />, "flipHorizontal"), rotate("Upside down", <FlipVerticalIcon />, "flipVertical")]} />
    <DropdownMenuSeparator />
    <Item slot="arrange.order" value="front">To the front</Item><Item slot="arrange.order" value="forward">One forward</Item><Item slot="arrange.order" value="backward">One back</Item><Item slot="arrange.order" value="back">To the back</Item>
    <DropdownMenuSeparator />
    <Item slot="arrange.group">Group</Item><Item slot="arrange.ungroup">Ungroup</Item>
    <DropdownMenuSeparator />
    <Item slot="more.duplicate">Duplicate</Item><Item slot="more.delete">Delete</Item>
  </ToolMenu>;
}

function TableMenu() {
  return <ToolMenu on label="Table" shown={<TableIcon />}>
    <Item slot="table.insertRowAbove">Row above</Item><Item slot="table.insertRowBelow">Row below</Item><Item slot="table.insertColumnLeft">Column left</Item><Item slot="table.insertColumnRight">Column right</Item>
    <DropdownMenuSeparator />
    <Item slot="table.headerRow">First row stands out</Item><Item slot="table.bandedRows">Every other row tinted</Item><Item slot="table.mergeCells">Merge cells</Item><Item slot="table.splitCell" value="cols2">Split cell</Item><Item slot="table.distributeRows">Same height</Item><Item slot="table.distributeColumns">Same width</Item>
    <Sub name="Lines">{([["All", "all"], ["Outside", "outside"], ["Inside", "inside"], ["Top", "top"], ["Bottom", "bottom"], ["None", "none"]] as const).map(([name, value]) => <DropdownMenuPlain key={value} slot="table.borderTarget" value={value}>{name}</DropdownMenuPlain>)}</Sub>
    <DropdownMenuSeparator />
    <Item slot="table.delete" value="rows">Delete row</Item><Item slot="table.delete" value="columns">Delete column</Item><Item slot="table.delete" value="table">Delete table</Item>
  </ToolMenu>;
}
const DropdownMenuPlain = ({ slot, value, children }: { slot: ChromeSlotId; value: string; children: ReactNode }) => <SlotItem slot={{ ...useSlot(slot, value), isActive: false }}>{children}</SlotItem>;

function Find({ mayChange, onClose }: { mayChange: boolean; onClose: () => void }) {
  const { query, matches, activeIndex, setQuery, next, previous, clear } = useDocumentSearch(), editor = usePptxEditor(), now = matches[activeIndex];
  return <FindBar place="these slides" text={query} count={matches.length} at={activeIndex} onText={setQuery} onStep={step => { if (step > 0) next(); else previous(); }} onClose={() => { clear(); onClose(); }}
    replace={mayChange ? { one: replacement => { if (now) editor?.exec({ type: "replace", match: now, replacement }); }, all: replacement => editor?.exec({ type: "replaceAll", query, replacement }) } : undefined} />;
}
