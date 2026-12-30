"use client";

import "@docx-editor.dev/core/styles/editor.css";
import "./office.css";
import { packagedFonts } from "@docx-editor.dev/fonts";
import { DocxEditor, useFonts, useTranslation, type ToolbarTranslate } from "@docx-editor.dev/react";
import { useEffect, useMemo, useState } from "react";
import { useAssistant } from "@/components/assistant";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { WordState } from "@/lib/live/word";
import { cn } from "@/lib/utils";
import { useDark } from "./shared";
import { WordSession } from "./word-session";

type Props = { document: Editable<WordState>; status: LiveStatus; mayChange: boolean };
const { Root, Menu, Toolbar, Viewport, Content, Navigation, PageNumber, FieldUpdateNotice, WriteLockNotice, RefusalNotice, Loading, FontNotice, OpenFailure, HeaderFooterChrome, NotesChrome } = DocxEditor;

/** A Word document as pages, with everybody's cursor in it. */
export function WordEditor({ document: open, status, mayChange }: Props) {
  const { me } = useAssistant();
  const fonts = useFonts(packagedFonts()), dark = useDark();
  const [session] = useState(() => new WordSession(open, me));
  const modules = useMemo(() => [{ id: "live", collaboration: { session } }], [session]);
  useEffect(() => session.follow(status, mayChange), [session, status, mayChange]);
  return <div className="office-frame flex min-h-0 flex-1 flex-col">
    <Root document={open.file} fonts={fonts} modules={modules} mode={mayChange ? "edit" : "view"} colorMode={dark ? "dark" : "light"} zoomMode="auto" author={me.name}>
      <div className={cn("docx-editor office-editor flex min-h-0 flex-1 flex-col", dark && "dark")}>
        {mayChange && <Tools />}
        <FieldUpdateNotice />
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <Navigation />
          <Viewport className={cn("min-w-0 flex-1", dark && "dark")}><HeaderFooterChrome /><NotesChrome /><Content /></Viewport>
          <PageNumber /><WriteLockNotice /><RefusalNotice /><Loading overlay />
        </div>
        <FontNotice />
      </div>
      <OpenFailure className={dark ? "dark" : undefined} />
    </Root>
  </div>;
}

function Tools() {
  const t = useTranslation().t as ToolbarTranslate;
  // Pebble saves by itself. Its header has the other things that a File menu has.
  return <div className="flex shrink-0 items-center border-b border-(--app-border) bg-(--doc-surface)">
    <Menu preset={false} overflow={false} t={t} className="shrink-0 pl-2 max-md:hidden"><Menu.Format /><Menu.Insert /></Menu>
    <Toolbar t={t} className="min-w-0 flex-1"><Toolbar.EditingMode hidden /><Toolbar.AddComment hidden /><Toolbar.Comments hidden /><Toolbar.Reviewers hidden /><Toolbar.Save hidden /></Toolbar>
  </div>;
}
