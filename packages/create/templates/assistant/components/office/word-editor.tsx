"use client";

import "@docx-editor.dev/core/styles/editor.css";
import "./office.css";
import { packagedFonts } from "@docx-editor.dev/fonts";
import { DocxEditor, LocaleProvider, useFonts } from "@docx-editor.dev/react";
import { useEffect, useMemo, useState } from "react";
import { useAssistant } from "@/components/assistant";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { WordState } from "@/lib/live/word";
import { cn } from "@/lib/utils";
import { useNarrow } from "./shared";
import { drawWordCharts } from "./word-charts";
import { WordSession } from "./word-session";
import { Details, Headings, WordTools } from "./word-tools";
import { documentWords } from "./words";

type Props = { document: Editable<WordState>; status: LiveStatus; mayChange: boolean };
drawWordCharts();

const { Root, Viewport, Content, ContextMenu, HyperLink, PageNumber, FieldUpdateNotice, WriteLockNotice, RefusalNotice, Loading, FontNotice, OpenFailure, HeaderFooterChrome, NotesChrome } = DocxEditor;

/** A Word document as pages, with everybody's cursor in it. */
export function WordEditor({ document: open, status, mayChange }: Props) {
  const { me } = useAssistant();
  const fonts = useFonts(packagedFonts()), [box, narrow] = useNarrow(), [panel, setPanel] = useState(false);
  const [session] = useState(() => new WordSession(open, me));
  const modules = useMemo(() => [{ id: "live", collaboration: { session } }], [session]);
  useEffect(() => session.follow(status, mayChange), [session, status, mayChange]);
  return <div ref={box} className={cn("office-frame flex min-h-0 flex-1 flex-col", narrow && "office-narrow")}>
    <LocaleProvider i18n={documentWords}><Root document={open.file} fonts={fonts} modules={modules} mode={mayChange ? "edit" : "view"} colorMode="light" zoomMode="auto" author={me.name}>
      {/* A page stays white in the dark too, as on paper. The tools and the headings stand outside: inside, the editor has other colors under the app's names. */}
      <WordTools mayChange={mayChange} panel={panel} onPanel={() => setPanel(!panel)} />
      <div className="relative flex min-h-0 flex-1">
        {panel && <Headings narrow={narrow} onClose={() => setPanel(false)} />}
        <div className="docx-editor office-editor flex min-w-0 flex-1 flex-col">
          <FieldUpdateNotice />
          <div className="relative flex min-h-0 min-w-0 flex-1">
            <Viewport className="min-w-0 flex-1"><HeaderFooterChrome /><NotesChrome /><Content /><ContextMenu /><HyperLink /></Viewport>
            <PageNumber />{mayChange && <WriteLockNotice />}<RefusalNotice /><Loading overlay />
          </div>
          <FontNotice />
        </div>
        {mayChange && <Details narrow={narrow} />}
      </div>
      <OpenFailure />
    </Root></LocaleProvider>
  </div>;
}
