// What a file is, for the pages and for the server.

export type DocumentKind = "word" | "sheet" | "slides" | "markdown" | "pdf" | "picture";

const office = "application/vnd.openxmlformats-officedocument";
const endings: Record<string, { kind: DocumentKind; mediaType: string }> = {
  docx: { kind: "word", mediaType: `${office}.wordprocessingml.document` }, docm: { kind: "word", mediaType: "application/vnd.ms-word.document.macroenabled.12" },
  xlsx: { kind: "sheet", mediaType: `${office}.spreadsheetml.sheet` }, xlsm: { kind: "sheet", mediaType: "application/vnd.ms-excel.sheet.macroenabled.12" },
  pptx: { kind: "slides", mediaType: `${office}.presentationml.presentation` }, pptm: { kind: "slides", mediaType: "application/vnd.ms-powerpoint.presentation.macroenabled.12" },
  md: { kind: "markdown", mediaType: "text/markdown; charset=utf-8" }, markdown: { kind: "markdown", mediaType: "text/markdown; charset=utf-8" },
  pdf: { kind: "pdf", mediaType: "application/pdf" },
  png: { kind: "picture", mediaType: "image/png" }, jpg: { kind: "picture", mediaType: "image/jpeg" }, jpeg: { kind: "picture", mediaType: "image/jpeg" }, gif: { kind: "picture", mediaType: "image/gif" },
};
/** These become a file of the kind beside them. */
const becomes: Record<string, "docx" | "xlsx"> = { csv: "xlsx", tsv: "xlsx", txt: "docx" };
/** The older formats, and the ones of other programs. */
const saveAs: Record<string, string> = { webp: "PNG picture", heic: "JPEG picture", svg: "PNG picture", doc: "Word document (.docx)", rtf: "Word document (.docx)", odt: "Word document (.docx)", pages: "Word document (.docx)", xls: "Excel workbook (.xlsx)", ods: "Excel workbook (.xlsx)", numbers: "Excel workbook (.xlsx)", ppt: "PowerPoint presentation (.pptx)", odp: "PowerPoint presentation (.pptx)", key: "PowerPoint presentation (.pptx)" };

export const kinds: Record<DocumentKind, { label: string; ending: string }> = {
  word: { label: "Word", ending: "docx" }, sheet: { label: "Excel", ending: "xlsx" }, slides: { label: "PowerPoint", ending: "pptx" }, markdown: { label: "Markdown", ending: "md" }, pdf: { label: "PDF", ending: "pdf" }, picture: { label: "Picture", ending: "png" },
};

export const endingOf = (name: string) => /\.([^.\s/\\]+)$/u.exec(name)?.[1]?.toLowerCase() ?? "";
export const documentKind = (name: string): DocumentKind | undefined => endings[endingOf(name)]?.kind;
export const documentType = (name: string) => endings[endingOf(name)]?.mediaType ?? "application/octet-stream";
export const becomesOf = (name: string) => becomes[endingOf(name)];
/** Its name without the ending. */
export const titleOf = (name: string) => documentKind(name) ? name.slice(0, name.lastIndexOf(".")) : name;
/** Files that open in an editor, in place of going to the assistant as they are. */
export const isOffice = (name: string) => ["word", "sheet", "slides"].includes(documentKind(name) ?? "");

/** Why a file can't be a document, or undefined when it can. */
export function notHere(name: string) {
  const ending = endingOf(name);
  if (endings[ending] || becomes[ending]) return;
  return saveAs[ending] ? `Save it as ${saveAs[ending]!.startsWith("E") ? "an" : "a"} ${saveAs[ending]} first, then add it again.` : "Only Word, Excel, PowerPoint, PDF, pictures, CSV and text can be opened here.";
}

/** What a file picker offers for Documents. The page makes a PNG of the last two. */
export const documentFiles = [...Object.keys(endings), ...Object.keys(becomes), "webp", "bmp"].map(ending => `.${ending}`).join();
/** The most a file can have. The whole file is in memory while it is changed. */
export const mostBytes = 50_000_000;
