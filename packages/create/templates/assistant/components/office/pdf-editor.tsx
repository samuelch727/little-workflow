"use client";

import { createPluginRegistration, type PluginRegistry } from "@embedpdf/core";
import type { PdfEngine, Rect } from "@embedpdf/models";
import { EmbedPDF, useDocumentState } from "@embedpdf/core/react";
import { usePdfiumEngine } from "@embedpdf/engines/react";
import { AnnotationLayer, AnnotationPluginPackage, LockModeType, useAnnotation, type AnnotationPlugin } from "@embedpdf/plugin-annotation/react";
import { DocumentContent, DocumentManagerPluginPackage, type DocumentManagerPlugin } from "@embedpdf/plugin-document-manager/react";
import { FormPluginPackage, type FormPlugin } from "@embedpdf/plugin-form/react";
import { InteractionManagerPluginPackage, PagePointerProvider } from "@embedpdf/plugin-interaction-manager/react";
import { PrintPluginPackage } from "@embedpdf/plugin-print/react";
import { RenderLayer, RenderPluginPackage } from "@embedpdf/plugin-render/react";
import { Scroller, ScrollPluginPackage } from "@embedpdf/plugin-scroll/react";
import { SearchLayer, SearchPluginPackage } from "@embedpdf/plugin-search/react";
import { SelectionLayer, SelectionPluginPackage } from "@embedpdf/plugin-selection/react";
import { ThumbnailPluginPackage } from "@embedpdf/plugin-thumbnail/react";
import { TilingLayer, TilingPluginPackage } from "@embedpdf/plugin-tiling/react";
import { Viewport, ViewportPluginPackage } from "@embedpdf/plugin-viewport/react";
import { ZoomGestureWrapper, ZoomMode, ZoomPluginPackage } from "@embedpdf/plugin-zoom/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAssistant } from "@/components/assistant";
import type { PdfState } from "@/lib/live/pdf";
import type { Editable, LiveStatus } from "@/lib/live/session";
import { pdfFonts } from "@/lib/office/pdf-fonts";
import { colorOf } from "./live";
import { fieldRenderers } from "./pdf-fields";
import { PdfMenu, PdfPages, PdfNotes, PdfTools, TextMenu, type Panel } from "./pdf-tools";
import { PdfSession } from "./pdf-session";
import { assistantColor, assistantStays, useNarrow } from "./shared";

type Props = { document: Editable<PdfState>; status: LiveStatus; mayChange: boolean };
const id = "pdf";

/** A PDF to read, fill in and mark, with everybody else's marks in it. */
export function PdfEditor({ document: open, status, mayChange }: Props) {
  const program = new URL("@embedpdf/pdfium/pdfium.wasm", import.meta.url).href;
  const [setup] = useState(() => ({ wasmUrl: new URL(program, location.href).href, worker: true, fontFallback: { ...pdfFonts, baseUrl: `${location.origin}/office/fonts` } })), { engine, error } = usePdfiumEngine(setup);
  const file = useFile(open);
  if (error) return <p role="alert" className="p-6 text-muted-foreground">The PDF viewer could not be started. {error.message}</p>;
  // The assistant can put a whole new file in its place, for example with other pages.
  return engine ? <Opened key={`${file.number} ${mayChange}`} {...{ open, status, mayChange, engine }} file={file.bytes} /> : <Waiting />;
}
const Waiting = () => <div role="status" aria-label="Loading" className="min-h-0 flex-1 bg-muted/50" />;

function useFile(open: Editable<PdfState>) {
  const [file, setFile] = useState({ bytes: open.state.file, number: 0 });
  useEffect(() => open.onChange(({ file }) => setFile(before => before.bytes === file ? before : { bytes: file, number: before.number + 1 })), [open]);
  return file;
}

const pen = { strokeWidth: 2.5, strokeColor: "#e11d48", color: "#e11d48" }, shape = { ...pen, color: "transparent" };
const tools = [
  { id: "ink", behavior: { deactivateToolAfterCreate: false, selectAfterCreate: false }, defaults: pen }, { id: "underline", defaults: { strokeColor: "#e11d48" } }, { id: "strikeout", defaults: { strokeColor: "#e11d48" } },
  { id: "square", defaults: shape }, { id: "circle", defaults: shape }, { id: "line", defaults: shape }, { id: "lineArrow", defaults: shape },
  { id: "freeText", defaults: { fontColor: "#1f2937", contents: "" }, clickBehavior: { enabled: true, defaultSize: { width: 160, height: 22 }, defaultContent: "" } },
];
type Inside = { open: Editable<PdfState>; status: LiveStatus; mayChange: boolean };

function Opened({ engine, file, ...inside }: Inside & { engine: PdfEngine; file: Uint8Array }) {
  const { me } = useAssistant();
  const [plugins] = useState(() => [
    createPluginRegistration(DocumentManagerPluginPackage, { maxDocuments: 1 }),
    createPluginRegistration(ViewportPluginPackage, { viewportGap: 16 }), createPluginRegistration(ScrollPluginPackage, { defaultPageGap: 16 }), createPluginRegistration(RenderPluginPackage, { withForms: false, withAnnotations: false }),
    createPluginRegistration(InteractionManagerPluginPackage), createPluginRegistration(SelectionPluginPackage), createPluginRegistration(TilingPluginPackage, { tileSize: 768, overlapPx: 5, extraRings: 0 }),
    createPluginRegistration(ZoomPluginPackage, { defaultZoomLevel: ZoomMode.Automatic, maxZoom: 8 }), createPluginRegistration(ThumbnailPluginPackage, { width: 112, paddingY: 12, gap: 12 }), createPluginRegistration(SearchPluginPackage),
    createPluginRegistration(AnnotationPluginPackage, { annotationAuthor: me.name, locked: inside.mayChange ? { type: LockModeType.Include, categories: ["form"] } : { type: LockModeType.All }, deactivateToolAfterCreate: true, selectAfterCreate: true, tools: tools as never }),
    createPluginRegistration(FormPluginPackage), createPluginRegistration(PrintPluginPackage),
  ]);
  const { open } = inside, [session] = useState(() => new PdfSession(open)), end = useRef<() => void>(undefined);
  useEffect(() => () => end.current?.(), []);
  // The document is opened only after we listen, so nothing that the viewer says is missed.
  const begin = async (registry: PluginRegistry) => {
    end.current?.();
    end.current = session.connect(registry.getPlugin<AnnotationPlugin>("annotation")!.provides().forDocument(id), registry.getPlugin<FormPlugin>("form")!.provides().forDocument(id));
    registry.getPlugin<DocumentManagerPlugin>("document-manager")!.provides().openDocumentBuffer({ buffer: new Uint8Array(file).buffer, name: "document.pdf", documentId: id });
  };
  return <EmbedPDF engine={engine} plugins={plugins} onInitialized={begin}>
    <DocumentContent documentId={id}>{({ isLoading, isError, isLoaded }) => isError ? <p role="alert" className="p-6 text-muted-foreground">This PDF can&apos;t be shown. It has a password, or it is damaged.</p> : isLoaded && !isLoading ? <Pages {...inside} session={session} /> : <Waiting />}</DocumentContent>
  </EmbedPDF>;
}

function Pages({ open, status, mayChange, session }: Inside & { session: PdfSession }) {
  const { state: marked, provides: marks } = useAnnotation(id), [box, narrow] = useNarrow(), fields = useMemo(() => fieldRenderers(session, mayChange), [session, mayChange]), [panel, setPanel] = useState<Panel>();
  const scale = useDocumentState(id)?.scale ?? 1;

  const chosen = marked.selectedUids[0], page = chosen ? marked.byUid[chosen]?.object.pageIndex : undefined;
  useEffect(() => { open.point(chosen === undefined || page === undefined ? null : { mark: chosen, page }); }, [open, chosen, page]);
  const written = useWritten(open);
  const people = [...status.others.flatMap(({ person, name, cursor }) => isCursor(cursor) ? [{ name: name.split(" ")[0]!, color: colorOf(person), ...cursor }] : []), ...written.map(mark => ({ mark, name: "Pebble", color: assistantColor }))];

  return <div ref={box} className="flex min-h-0 flex-1 flex-col" onKeyDownCapture={event => {
    const key = event.key.toLowerCase(), target = event.target as HTMLElement;
    if ((event.metaKey || event.ctrlKey) && key === "f") { event.preventDefault(); setPanel("find"); return; }
    if (!mayChange || target.closest("input, textarea, [contenteditable=true]")) return;
    if ((event.metaKey || event.ctrlKey) && (key === "z" || key === "y")) { event.preventDefault(); if (key === "y" || event.shiftKey) open.redo(); else open.undo(); }
    else if ((key === "delete" || key === "backspace") && marked.selectedUids.length) { event.preventDefault(); marks?.deleteAnnotations(marked.selectedUids.flatMap(each => marked.byUid[each] ? [{ id: each, pageIndex: marked.byUid[each].object.pageIndex }] : [])); }
    else if (key === "escape") { marks?.setActiveTool(null); marks?.deselectAnnotation(); }
  }}>
    <PdfTools {...{ id, open, mayChange, narrow, panel, setPanel }} />
    <div className="relative flex min-h-0 flex-1">
      {panel === "pages" && <PdfPages id={id} narrow={narrow} onClose={() => setPanel(undefined)} />}
      <Viewport documentId={id} data-pdf="" tabIndex={0} className="min-w-0 flex-1 bg-muted/60 outline-none">
        <ZoomGestureWrapper documentId={id}>
          <Scroller documentId={id} renderPage={({ pageIndex, width, height }) => <PagePointerProvider documentId={id} pageIndex={pageIndex} className="bg-white shadow-sm ring-1 ring-black/5" style={{ width, height }}>
            <RenderLayer documentId={id} pageIndex={pageIndex} scale={1} className="pointer-events-none" />
            <TilingLayer documentId={id} pageIndex={pageIndex} className="pointer-events-none" />
            <SearchLayer documentId={id} pageIndex={pageIndex} highlightColor="#fde68a" activeHighlightColor="#fb923c" className="pointer-events-none" />
            <SelectionLayer documentId={id} pageIndex={pageIndex} textStyle={{ background: "rgb(59 130 246 / 30%)" }} selectionMenu={props => <TextMenu {...props} {...{ id, mayChange }} />} />
            <AnnotationLayer documentId={id} pageIndex={pageIndex} annotationRenderers={fields} selectionOutline={{ color: "#3b82f6", style: "solid", width: 1, offset: 2 }} resizeUI={{ size: 10, color: "#3b82f6" }} vertexUI={{ size: 10, color: "#3b82f6" }} selectionMenu={props => <PdfMenu {...props} {...{ id, mayChange }} />} />
            <Others people={people.flatMap(({ mark, ...person }) => { const at = marked.byUid[mark]?.object; return at?.pageIndex === pageIndex ? [{ ...person, rect: at.rect }] : []; })} scale={scale} />
          </PagePointerProvider>} />
        </ZoomGestureWrapper>
      </Viewport>
      {panel === "notes" && <PdfNotes {...{ id, narrow }} onClose={() => setPanel(undefined)} />}
    </div>
  </div>;
}

/** What the others have in their hands, and what the assistant wrote a moment ago. */
function Others({ people, scale }: { people: { name: string; color: string; rect: Rect }[]; scale: number }) {
  return people.map(({ name, color, rect: { origin, size } }, at) => <div key={at} className="pointer-events-none absolute z-10 rounded-sm border-2" style={{ borderColor: color, left: origin.x * scale - 4, top: origin.y * scale - 4, width: size.width * scale + 8, height: size.height * scale + 8 }}>
    <span className="absolute bottom-full -left-0.5 rounded-t-sm px-1.5 text-[11px]/4 font-medium whitespace-nowrap text-white" style={{ background: color }}>{name}</span>
  </div>);
}

type Cursor = { mark: string; page: number };
const isCursor = (value: unknown): value is Cursor => typeof value === "object" && value !== null && typeof (value as Cursor).mark === "string";

/** The marks that the assistant made a moment ago. */
function useWritten(open: Editable<PdfState>) {
  const [written, setWritten] = useState<string[]>([]), known = useRef(open.state), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const end = open.onChange((state, assistant) => {
      const { marks } = known.current;
      known.current = state;
      const made = assistant ? Object.keys(state.marks).filter(mark => state.marks[mark] && !marks[mark]) : [];
      if (!made.length) return;
      setWritten(made);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setWritten([]), assistantStays);
    });
    return () => { end(); clearTimeout(timer.current); };
  }, [open]);
  return written;
}
