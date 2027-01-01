import "@docx-editor.dev/core/styles/editor.css";
import "../office/office.css";
import { packagedFonts } from "@docx-editor.dev/fonts";
import { DocxEditor, useFonts } from "@docx-editor.dev/react";
import { drawWordCharts } from "../office/word-charts";
import { draw, pictureOf, settled } from "./drawn";
import { pageWidth, type Pages } from "./pages";

const { Root, Viewport, Content, HeaderFooterChrome, NotesChrome, Loading } = DocxEditor;

function Word({ file }: { file: Uint8Array }) {
  const fonts = useFonts(packagedFonts());
  return <Root document={file} fonts={fonts} mode="view" colorMode="light" zoom={1}>
    <div className="docx-editor office-editor flex h-full flex-col"><Viewport className="min-h-0 flex-1"><HeaderFooterChrome /><NotesChrome /><Content /></Viewport><Loading overlay /></div>
  </Root>;
}

/** The pages of a Word document, as the editor shows them. */
export async function wordPages(file: Uint8Array): Promise<Pages> {
  drawWordCharts();
  const { box, close } = draw(<Word file={file} />, { width: 1400, light: true });
  const pages = () => [...box.querySelectorAll<HTMLElement>(".docx-page[data-page-index]")];
  // The first pages are there before the others, and the editor shows a sign below them until all are.
  await settled(box, () => pages().length && !box.querySelector(".docx-editor__loading, .docx-opening-indicator"));
  return {
    count: pages().length, close, name: number => `Page ${number}`,
    page: async number => {
      pages()[number - 1]!.scrollIntoView({ block: "start" });
      // A page that is out of sight is empty.
      await settled(box, () => pages()[number - 1]?.dataset["materialized"] !== "false");
      const page = pages()[number - 1]!;
      return pictureOf(page, { scale: pageWidth / page.offsetWidth });
    },
  };
}
