"use client";

import { PdfAnnotationSubtype, PdfBlendMode, type PdfAnnotationObject } from "@embedpdf/models";
import { useAnnotation, type AnnotationSelectionMenuProps } from "@embedpdf/plugin-annotation/react";
import { usePrint } from "@embedpdf/plugin-print/react";
import { useScroll } from "@embedpdf/plugin-scroll/react";
import { useSearch } from "@embedpdf/plugin-search/react";
import { useSelectionCapability, type SelectionSelectionMenuProps } from "@embedpdf/plugin-selection/react";
import { ThumbImg, ThumbnailsPane } from "@embedpdf/plugin-thumbnail/react";
import { useZoom, ZoomMode } from "@embedpdf/plugin-zoom/react";
import { ChevronDownIcon, ChevronUpIcon, CopyIcon, HighlighterIcon, ImageIcon, MessageSquareIcon, MinusIcon, MousePointer2Icon, PanelLeftIcon, PencilIcon, PlusIcon, PrinterIcon, Redo2Icon, SearchIcon, ShapesIcon, SignatureIcon, StrikethroughIcon, Trash2Icon, TypeIcon, UnderlineIcon, Undo2Icon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useAssistant } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import type { PdfState } from "@/lib/live/pdf";
import type { Editable } from "@/lib/live/session";
import { anyId } from "@/lib/line";
import { asPicture, pickFiles } from "@/lib/pictures";
import { cn } from "@/lib/utils";
import { isMark } from "./pdf-session";
import { SignDialog } from "./pdf-sign";
import { keys, Tool, ToolGap, ToolMenu, Toolbar } from "./toolbar";

export type Panel = "pages" | "notes" | "find" | undefined;
const inks = ["#ffcd45", "#86efac", "#93c5fd", "#fda4af", "#1f2937", "#e11d48"];
const shapes = [["Rectangle", "square"], ["Circle", "circle"], ["Arrow", "lineArrow"], ["Line", "line"]] as const;
const noted = ({ contents, type }: PdfAnnotationObject) => type === PdfAnnotationSubtype.TEXT || Boolean(contents) && type !== PdfAnnotationSubtype.FREETEXT && type !== PdfAnnotationSubtype.STAMP;

/** Puts a picture or a signature in the middle of what the person sees. */
function usePutPicture(id: string) {
  const { provides: marks } = useAnnotation(id), { provides: scroll } = useScroll(id), { me } = useAssistant();
  return async (file: File, width: number) => {
    const picture = await asPicture(file), { width: wide, height: high } = await createImageBitmap(picture), data = await picture.arrayBuffer();
    if (!marks || !scroll) return;
    const { pageVisibilityMetrics } = scroll.getMetrics(), at = [...pageVisibilityMetrics].sort((a, b) => b.visiblePercentage - a.visiblePercentage)[0];
    if (!at) return;
    const { pageX, pageY, visibleWidth, visibleHeight } = at.original, size = { width, height: width * high / wide }, uid = anyId();
    marks.createAnnotation(at.pageNumber - 1, { id: uid, type: PdfAnnotationSubtype.STAMP, pageIndex: at.pageNumber - 1, rect: { origin: { x: Math.max(0, pageX + (visibleWidth - size.width) / 2), y: Math.max(0, pageY + (visibleHeight - size.height) / 2) }, size }, flags: ["print"], author: me.name, created: new Date() } as PdfAnnotationObject, { data, mimeType: picture.type } as never);
    marks.setSelection([uid]);
  };
}

export function PdfTools({ id, open, mayChange, narrow, panel, setPanel }: { id: string; open: Editable<PdfState>; mayChange: boolean; narrow: boolean; panel: Panel; setPanel: (panel: Panel) => void }) {
  const { state, provides: marks } = useAnnotation(id), { state: zoom, provides: zoomer } = useZoom(id), { provides: print } = usePrint(id), put = usePutPicture(id), [signing, setSigning] = useState(false);
  const tool = state.activeToolId, use = (name: string) => () => marks?.setActiveTool(tool === name ? null : name), notes = Object.values(state.byUid).filter(({ object }) => isMark(object) && noted(object)).length;
  if (panel === "find") return <Find id={id} onClose={() => setPanel(undefined)} />;
  const flip = (name: Panel) => () => setPanel(panel === name ? undefined : name);
  return <Toolbar label="PDF tools">
    <Tool label="Pages" on={panel === "pages"} onClick={flip("pages")}><PanelLeftIcon /></Tool>
    <PageNumber id={id} />
    <ToolGap />
    {!narrow && <Tool label="Smaller" onClick={() => zoomer?.zoomOut()}><MinusIcon /></Tool>}
    <ToolMenu label="Zoom" shown={<span className="tabular-nums">{Math.round(zoom.currentZoomLevel * 100)}%</span>}>
      <DropdownMenuItem onClick={() => zoomer?.requestZoom(ZoomMode.FitWidth)}>Fit width</DropdownMenuItem><DropdownMenuItem onClick={() => zoomer?.requestZoom(ZoomMode.FitPage)}>Fit page</DropdownMenuItem>
      {[0.5, 0.75, 1, 1.25, 1.5, 2, 4].map(level => <DropdownMenuItem key={level} onClick={() => zoomer?.requestZoom(level)}>{level * 100}%</DropdownMenuItem>)}
    </ToolMenu>
    {!narrow && <Tool label="Bigger" onClick={() => zoomer?.zoomIn()}><PlusIcon /></Tool>}
    {mayChange && <>
      <ToolGap />
      <Tool label="Undo" keys={keys("Mod+Z")} disabled={!open.canUndo} onClick={() => open.undo()}><Undo2Icon /></Tool>
      <Tool label="Redo" keys={keys("Mod+Shift+Z")} disabled={!open.canRedo} onClick={() => open.redo()}><Redo2Icon /></Tool>
      <ToolGap />
      <Tool label="Select" on={!tool} onClick={() => marks?.setActiveTool(null)}><MousePointer2Icon /></Tool>
      <Tool label="Highlight" on={tool === "highlight"} onClick={use("highlight")}><HighlighterIcon /></Tool>
      <Tool label="Underline" on={tool === "underline"} onClick={use("underline")}><UnderlineIcon /></Tool>
      <Tool label="Strike out" on={tool === "strikeout"} onClick={use("strikeout")}><StrikethroughIcon /></Tool>
      <Tool label="Draw" on={tool === "ink"} onClick={use("ink")}><PencilIcon /></Tool>
      <Tool label="Text" on={tool === "freeText"} onClick={use("freeText")}><TypeIcon /></Tool>
      <Tool label="Note" on={tool === "textComment"} onClick={use("textComment")}><MessageSquareIcon /></Tool>
      <ToolMenu label="Shapes" shown={<ShapesIcon />} className={cn(shapes.some(([, name]) => name === tool) && "bg-muted text-foreground")}>{shapes.map(([label, name]) => <DropdownMenuItem key={name} onClick={() => marks?.setActiveTool(name)}>{label}</DropdownMenuItem>)}</ToolMenu>
      <Tool label="Picture" onClick={() => void pickFiles("image/*").then(([file]) => file && put(file, 200))}><ImageIcon /></Tool>
      {/* Where the row is too narrow for all of it, this one stays in sight. */}
      <Button type="button" variant="ghost" className="sticky right-0 z-10 gap-1.5 bg-background px-2 font-normal text-muted-foreground shadow-[-0.75rem_0_0.75rem_-0.25rem_var(--background),0.75rem_0_0_var(--background)] max-md:h-9" onClick={() => setSigning(true)}><SignatureIcon />Sign</Button>
    </>}
    <span className="flex-1" />
    {notes > 0 && <Button type="button" variant="ghost" data-on={panel === "notes" || undefined} className="gap-1.5 px-2 font-normal text-muted-foreground data-on:bg-muted data-on:text-foreground max-md:h-9" onClick={flip("notes")}><MessageSquareIcon /><span className="tabular-nums">{notes}</span><span className="sr-only">notes</span></Button>}
    <Tool label="Print" onClick={() => print?.print()}><PrinterIcon /></Tool>
    <Tool label="Find" keys={keys("Mod+F")} onClick={() => setPanel("find")}><SearchIcon /></Tool>
    {signing && <SignDialog onClose={() => setSigning(false)} onSign={file => { setSigning(false); void put(file, 160); }} />}
  </Toolbar>;
}

function PageNumber({ id }: { id: string }) {
  const { state: { currentPage, totalPages }, provides } = useScroll(id), [text, setText] = useState<string>();
  const go = () => { const page = Number(text); if (Number.isInteger(page) && page >= 1 && page <= totalPages) provides?.scrollToPage({ pageNumber: page }); setText(undefined); };
  return <label className="flex shrink-0 items-center gap-1 px-1 text-sm text-muted-foreground tabular-nums"><span className="sr-only">Page</span>
    <input inputMode="numeric" value={text ?? currentPage} onChange={event => setText(event.target.value)} onFocus={event => event.target.select()} onBlur={go} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} className="h-7 w-9 rounded-md border bg-transparent text-center text-foreground outline-none focus:border-ring" />/ {totalPages}</label>;
}

function Find({ id, onClose }: { id: string; onClose: () => void }) {
  const { state: { total, activeResultIndex, results, loading }, provides: search } = useSearch(id), { provides: scroll } = useScroll(id), [text, setText] = useState("");
  // The library makes these anew each time it draws.
  const now = useRef({ search, scroll });
  useEffect(() => { now.current = { search, scroll }; });
  useEffect(() => { now.current.search?.startSearch(); return () => now.current.search?.stopSearch(); }, []);
  useEffect(() => { const timer = setTimeout(() => now.current.search?.searchAllPages(text.trim()), 200); return () => clearTimeout(timer); }, [text]);
  const found = results[activeResultIndex];
  useEffect(() => { const place = found?.rects[0]?.origin; if (found && place) now.current.scroll?.scrollToPage({ pageNumber: found.pageIndex + 1, pageCoordinates: { x: place.x, y: place.y }, alignY: 40, behavior: "smooth" }); }, [found]);
  return <div className="flex h-11 shrink-0 items-center gap-1 border-b bg-background pr-1 pl-3 text-sm">
    <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    <input autoFocus aria-label="Find" placeholder="Find in this PDF" value={text} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === "Escape") onClose(); if (event.key === "Enter" && !event.nativeEvent.isComposing) if (event.shiftKey) search?.previousResult(); else search?.nextResult(); }} className="h-full min-w-0 flex-1 bg-transparent px-2 outline-none" />
    {text.trim() && !loading && <span className="px-1 text-xs text-muted-foreground tabular-nums">{total ? `${activeResultIndex + 1} of ${total}` : "Not found"}</span>}
    <Button type="button" variant="ghost" size="icon" aria-label="Before" onClick={() => search?.previousResult()} disabled={!total}><ChevronUpIcon /></Button>
    <Button type="button" variant="ghost" size="icon" aria-label="Next" onClick={() => search?.nextResult()} disabled={!total}><ChevronDownIcon /></Button>
    <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}><XIcon /></Button>
  </div>;
}

/** The pages as small pictures. */
export function PdfPages({ id, narrow, onClose }: { id: string; narrow: boolean; onClose: () => void }) {
  const { state: { currentPage }, provides: scroll } = useScroll(id);
  return <ThumbnailsPane documentId={id} aria-label="Pages" className={cn("w-36 shrink-0 border-r bg-background", narrow && "absolute inset-y-0 left-0 z-20 shadow-lg")}>{(page: Thumb) =>
    <button key={page.pageIndex} type="button" aria-label={`Page ${page.pageIndex + 1}`} aria-current={page.pageIndex + 1 === currentPage || undefined} onClick={() => { scroll?.scrollToPage({ pageNumber: page.pageIndex + 1 }); if (narrow) onClose(); }}
      className="group absolute inset-x-0 flex flex-col items-center outline-none" style={{ top: page.top, height: page.wrapperHeight }}>
      <span className="overflow-hidden rounded-sm bg-white shadow-sm ring-1 ring-black/10 group-focus-visible:ring-2 group-aria-current:ring-2 group-aria-current:ring-foreground" style={{ width: page.width, height: page.height }}><ThumbImg documentId={id} meta={page as never} /></span>
      <span className="pt-1 text-xs text-muted-foreground tabular-nums">{page.pageIndex + 1}</span>
    </button>}</ThumbnailsPane>;
}
type Thumb = { pageIndex: number; width: number; height: number; wrapperHeight: number; top: number };

/** What people wrote, from the first page to the last. */
export function PdfNotes({ id, narrow, onClose }: { id: string; narrow: boolean; onClose: () => void }) {
  const { state, provides: marks } = useAnnotation(id), { provides: scroll } = useScroll(id);
  const all = Object.values(state.byUid).map(({ object }) => object).filter(object => isMark(object) && noted(object)).sort((a, b) => a.pageIndex - b.pageIndex || a.rect.origin.y - b.rect.origin.y);
  return <aside aria-label="Notes" className={cn("flex w-64 shrink-0 flex-col gap-1 overflow-y-auto border-l bg-background p-2", narrow && "absolute inset-y-0 right-0 z-20 shadow-lg")}>
    {all.map(each => <button key={each.id} type="button" aria-current={state.selectedUids.includes(each.id) || undefined} className="rounded-lg p-2.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted aria-current:bg-muted"
      onClick={() => { scroll?.scrollToPage({ pageNumber: each.pageIndex + 1, pageCoordinates: { x: each.rect.origin.x, y: each.rect.origin.y }, alignY: 30 }); marks?.setSelection([each.id]); if (narrow) onClose(); }}>
      <span className="flex items-center gap-2 text-xs text-muted-foreground"><span className="size-2 shrink-0 rounded-full" style={{ background: inkOf(each) }} /><span className="truncate">{each.author}</span><span className="ml-auto shrink-0">Page {each.pageIndex + 1}</span></span>
      <span className="mt-1 block whitespace-pre-wrap">{each.contents || <span className="text-muted-foreground">Empty</span>}</span>
    </button>)}
  </aside>;
}
const inkOf = (mark: PdfAnnotationObject) => ("fontColor" in mark ? mark.fontColor : "strokeColor" in mark ? mark.strokeColor : undefined) ?? "#ffcd45";

/** A small box under what is chosen. It turns with the page, so its place comes from the viewer. */
function Floating({ menuWrapperProps, rect, children }: Pick<AnnotationSelectionMenuProps, "menuWrapperProps" | "rect"> & { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  // Beside the edge of the window it moves in, and at the bottom it goes above.
  useLayoutEffect(() => {
    const menu = box.current, view = menu?.closest("[data-pdf]")?.getBoundingClientRect();
    if (!menu || !view) return;
    menu.style.marginLeft = menu.style.marginTop = "";
    const { left, right, bottom, height } = menu.getBoundingClientRect(), above = rect.size.height + height + 40;
    menu.style.marginLeft = `${Math.max(view.left + 8 - left, 0) || Math.min(view.right - 8 - right, 0)}px`;
    if (bottom > view.bottom && bottom - above - height > view.top) menu.style.marginTop = `${-above}px`;
  });
  return <div {...menuWrapperProps}><div ref={box} onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()} className="absolute left-1/2 flex w-max -translate-x-1/2 cursor-default flex-col rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10" style={{ top: rect.size.height + 10, pointerEvents: "auto" }}>{children}</div></div>;
}

/** For text that somebody marked with the mouse. */
export function TextMenu({ id, mayChange, selected, menuWrapperProps, rect }: SelectionSelectionMenuProps & { id: string; mayChange: boolean }) {
  const { provides: marks } = useAnnotation(id), { provides: selection } = useSelectionCapability(), { me } = useAssistant();
  if (!selected || !selection) return null;
  const add = (type: PdfAnnotationSubtype, strokeColor: string) => () => {
    for (const { pageIndex, rect, segmentRects } of selection.getFormattedSelection(id)) marks?.createAnnotation(pageIndex, { id: anyId(), type, pageIndex, rect, segmentRects, strokeColor, color: strokeColor, opacity: 1, ...type === PdfAnnotationSubtype.HIGHLIGHT && { blendMode: PdfBlendMode.Multiply }, author: me.name, created: new Date() } as PdfAnnotationObject);
    selection.clear(id);
  };
  return <Floating {...{ menuWrapperProps, rect }}><div className="flex">
    <Tool label="Copy" onClick={() => { selection.copyToClipboard(id); selection.clear(id); }}><CopyIcon /></Tool>
    {mayChange && <><Tool label="Highlight" onClick={add(PdfAnnotationSubtype.HIGHLIGHT, "#ffcd45")}><HighlighterIcon /></Tool><Tool label="Underline" onClick={add(PdfAnnotationSubtype.UNDERLINE, "#e11d48")}><UnderlineIcon /></Tool><Tool label="Strike out" onClick={add(PdfAnnotationSubtype.STRIKEOUT, "#e11d48")}><StrikethroughIcon /></Tool></>}
  </div></Floating>;
}

/** For a mark: its color, a note about it, and a way to take it away. */
export function PdfMenu({ id, mayChange, selected, menuWrapperProps, rect, context }: AnnotationSelectionMenuProps & { id: string; mayChange: boolean }) {
  const { provides: marks } = useAnnotation(id), { object } = context.annotation, { type, pageIndex } = object;
  if (!selected || !mayChange || !isMark(object)) return null;
  const change = (patch: Partial<PdfAnnotationObject>) => marks?.updateAnnotation(pageIndex, object.id, patch);
  const paint = (color: string) => change((type === PdfAnnotationSubtype.FREETEXT ? { fontColor: color } : { strokeColor: color, ..."color" in object && object.color !== "transparent" && type !== PdfAnnotationSubtype.SQUARE && type !== PdfAnnotationSubtype.CIRCLE && { color } }) as Partial<PdfAnnotationObject>);
  return <Floating {...{ menuWrapperProps, rect }}>
    <div className="flex items-center justify-between gap-0.5">
      {type !== PdfAnnotationSubtype.STAMP && inks.map(color => <button key={color} type="button" aria-label={color} aria-pressed={inkOf(object).toLowerCase() === color} onClick={() => paint(color)} className="grid size-8 place-items-center rounded-md hover:bg-muted"><span className="size-4 rounded-full outline outline-foreground/15 ring-offset-2 ring-offset-popover in-aria-pressed:ring-2 in-aria-pressed:ring-foreground/40" style={{ background: color }} /></button>)}
      <Tool label="Delete" onClick={() => marks?.deleteAnnotation(pageIndex, object.id)}><Trash2Icon /></Tool>
    </div>
    {type !== PdfAnnotationSubtype.FREETEXT && type !== PdfAnnotationSubtype.STAMP && <Note key={object.id} text={object.contents ?? ""} begins={type === PdfAnnotationSubtype.TEXT && !object.contents} onText={contents => change({ contents })} />}
  </Floating>;
}
function Note({ text, begins, onText }: { text: string; begins: boolean; onText: (text: string) => void }) {
  const [draft, setDraft] = useState(text), last = useRef({ draft: text, saved: text, onText });
  useEffect(() => { last.current = { ...last.current, draft, onText }; });
  useEffect(() => { last.current.saved = text; setDraft(text); }, [text]);
  const save = () => { const { draft, saved, onText } = last.current; if (draft === saved) return; last.current.saved = draft; onText(draft); };
  // The box goes away as soon as somebody clicks elsewhere.
  useEffect(() => () => save(), []);
  return <textarea aria-label="Note" autoFocus={begins} rows={2} placeholder="Write a note" value={draft} onChange={event => setDraft(event.target.value)} onBlur={save} onKeyDown={event => event.stopPropagation()} className="mt-1 field-sizing-content max-h-40 w-full resize-none rounded-md bg-muted/60 px-2 py-1.5 text-sm outline-none" />;
}
