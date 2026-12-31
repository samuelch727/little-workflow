import { liveKind } from "@/lib/live/kinds";
import { stillDocument, type Editable } from "@/lib/live/session";
import { MarkdownEditor } from "../office/markdown-editor";
import { draw, piecesOf, settled } from "./drawn";
import type { Pages } from "./pages";

/** A Markdown document as the editor shows it. */
export async function markdownPages(file: Uint8Array): Promise<Pages> {
  const document = await stillDocument("", await liveKind("markdown"), file) as Editable<string>;
  const { box, close } = draw(<MarkdownEditor document={document} mayChange={false} status={{ state: "ready", mayChange: false, saved: true, others: [], assistant: false }} />, { width: 768, height: 300 });
  const page = () => box.querySelector<HTMLElement>(".markdown-page");
  await settled(box, page);
  return piecesOf(page()!, close, getComputedStyle(globalThis.document.body).backgroundColor);
}
