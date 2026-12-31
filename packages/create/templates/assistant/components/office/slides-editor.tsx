"use client";

import "@pptx-editor.dev/react/styles.css";
import "./office.css";
import { packagedFonts } from "@docx-editor.dev/fonts";
import { FormatPanel, listenPaneRequests, PptxEditor, useEditorState, useEditorValueCommand, useFonts, usePptxEditor } from "@pptx-editor.dev/react";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAssistant } from "@/components/assistant";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { SlidesState } from "@/lib/live/slides";
import { cn } from "@/lib/utils";
import { useDark, useNarrow } from "./shared";
import { drawCharts } from "./slides-charts";
import { SlidesSession } from "./slides-session";
import { Layouts, SlidesTools } from "./slides-tools";
import { Tool, ToolMenu } from "./toolbar";
import { slideWords } from "./words";

drawCharts();

const { Root, Viewport, Content, HyperLink, SlideRail, SidePanel, NotesPane, EditNotice, FontNotice, Loading, OpenFailure, Slideshow } = PptxEditor;
type Props = { document: Editable<SlidesState>; status: LiveStatus; mayChange: boolean };
type Mode = "chart" | "shape" | undefined;

/** A deck of slides, with everybody's cursor in it. */
export function SlidesEditor({ document: open, status, mayChange }: Props) {
  const { me } = useAssistant();
  const fonts = useFonts(packagedFonts()), dark = useDark(), [box, narrow] = useNarrow(), [panel, setPanel] = useState(true), [details, setDetails] = useState<Mode>();
  const [session] = useState(() => new SlidesSession(open, me));
  const modules = useMemo(() => [{ id: "live", collaboration: { session } }], [session]);
  useEffect(() => session.follow(status), [session, status]);
  return <div ref={box} className={cn("office-frame flex min-h-0 flex-1 flex-col", narrow && "office-narrow")}>
    <Root document={open.file} fonts={fonts} modules={modules} mode={mayChange ? "edit" : "view"} colorMode={dark ? "dark" : "light"} author={me.name} locale={slideWords} popups={{ find: false }}>
      {/* The tools and the panels stand outside: inside, the editor has other colors under the app's names. */}
      <SlidesTools mayChange={mayChange} narrow={narrow} panel={panel} onPanel={() => setPanel(!panel)} onDetails={setDetails} />
      <div className={cn("flex min-h-0 flex-1", narrow && "flex-col-reverse")}>
        {panel && <div className={cn("flex shrink-0 bg-background", narrow ? "border-t" : "w-48 flex-col border-r")}>
          <Viewport className="office-editor office-rail"><SlideRail preset={false} toggle={false} orientation={narrow ? "horizontal" : "vertical"} /></Viewport>
          {mayChange && <NewSlide narrow={narrow} />}
        </div>}
        <Viewport className="office-editor office-stage"><Content /><HyperLink /><EditNotice /><Loading overlay /><FontNotice /><NotesPane defaultOpen={false} /><OpenFailure /><Slideshow /></Viewport>
        {mayChange && <Details narrow={narrow} mode={details} onMode={setDetails} />}
      </div>
    </Root>
  </div>;
}

function NewSlide({ narrow }: { narrow: boolean }) {
  const add = useEditorValueCommand("slide.add");
  return <div className={cn("flex items-center", narrow ? "border-l px-1" : "border-t p-1.5")}><ToolMenu label="New slide" plain={narrow} className={cn(!narrow && "w-full justify-start")} shown={<span className="flex flex-1 items-center justify-center gap-1.5 md:justify-start"><PlusIcon />{!narrow && "New slide"}</span>}><Layouts onPick={add.execute} /></ToolMenu></div>;
}

/** A chart's numbers, or the colors and lines of a shape. It opens from the tools and from the menu of a right click. */
function Details({ narrow, mode, onMode }: { narrow: boolean; mode: Mode; onMode: (mode: Mode) => void }) {
  const editor = usePptxEditor(), marked = useEditorState(({ selection, chart }) => chart ? "chart" : selection.kind === "none" ? undefined : "shape");
  useEffect(() => editor ? listenPaneRequests(editor, pane => onMode(pane === "chart" ? "chart" : "shape")) : undefined, [editor, onMode]);
  if (!mode || !marked || mode === "chart" && marked !== "chart") return null;
  const name = mode === "chart" ? "Chart" : "Shape";
  return <aside aria-label={name} className={cn("flex w-72 shrink-0 flex-col overflow-y-auto border-l bg-background", narrow && "absolute inset-y-0 right-0 z-20 shadow-lg")}>
    <div className="flex h-11 shrink-0 items-center justify-between pr-2 pl-4 text-sm font-medium">{name}<Tool label="Close" onClick={() => onMode(undefined)}><XIcon /></Tool></div>
    <Viewport className="office-editor office-details">{mode === "chart" ? <SidePanel tab="chart" /> : <FormatPanel />}</Viewport>
  </aside>;
}
