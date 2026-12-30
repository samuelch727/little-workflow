"use client";

import "@pptx-editor.dev/react/styles.css";
import "./office.css";
import { packagedFonts } from "@docx-editor.dev/fonts";
import { PptxEditor, useFonts, useSlideshow } from "@pptx-editor.dev/react";
import { PlayIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAssistant } from "@/components/assistant";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { SlidesState } from "@/lib/live/slides";
import { cn } from "@/lib/utils";
import { useDark, useNarrow } from "./shared";
import { drawCharts } from "./slides-charts";
import { SlidesSession } from "./slides-session";

drawCharts();

const { Menu, Toolbar } = PptxEditor;
type Props = { document: Editable<SlidesState>; status: LiveStatus; mayChange: boolean };

/** A deck of slides, with everybody's cursor in it. */
export function SlidesEditor({ document: open, status, mayChange }: Props) {
  const { me } = useAssistant();
  const fonts = useFonts(packagedFonts()), dark = useDark(), [box, narrow] = useNarrow();
  const [session] = useState(() => new SlidesSession(open, me));
  const modules = useMemo(() => [{ id: "live", collaboration: { session } }], [session]);
  useEffect(() => session.follow(status), [session, status]);
  // Pebble saves by itself, and its header has the other things of a File menu.
  const menus = mayChange ? <><Menu.File hidden /><Menu.Edit hidden /><Menu.View hidden /></> : <><Menu.File hidden /><Menu.Edit hidden /><Menu.View hidden /><Menu.Insert hidden /><Menu.Format hidden /><Menu.Arrange hidden /></>;
  return <div ref={box} className={cn("office-frame flex min-h-0 flex-1 flex-col", narrow && "office-narrow")}>
    <PptxEditor document={open.file} fonts={fonts} modules={modules} mode={mayChange ? "edit" : "view"} colorMode={dark ? "dark" : "light"} author={me.name} className="office-editor"
      menu={{ children: menus }} toolbar={mayChange && { children: <Toolbar.Group id="present" label="Slide show" pinned><Present /></Toolbar.Group> }}
      slideRail={{ orientation: narrow ? "horizontal" : "vertical" }} notesPane={narrow ? false : { defaultOpen: false }} />
  </div>;
}

function Present() {
  const { start } = useSlideshow();
  return <Toolbar.Action label="Present" icon={<PlayIcon className="size-4" />} onSelect={() => start("current")} />;
}
