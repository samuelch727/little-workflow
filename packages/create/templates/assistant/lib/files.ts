import { LittleAgentError } from "@little-stack/littledb/agents/client";
import type { FileUIPart, UIMessage } from "ai";

const office = "application/vnd.openxmlformats-officedocument", open = "application/vnd.oasis.opendocument";

/** The files that LittleDB takes, by the end of their name. It looks into a file too, so the wrong name doesn't help. */
const types: Record<string, [mediaType: string, kind: string]> = {
  png: ["image/png", "Picture"], jpg: ["image/jpeg", "Picture"], jpeg: ["image/jpeg", "Picture"], webp: ["image/webp", "Picture"], gif: ["image/gif", "Picture"],
  pdf: ["application/pdf", "PDF"],
  docx: [`${office}.wordprocessingml.document`, "Document"], doc: ["application/msword", "Document"], odt: [`${open}.text`, "Document"],
  xlsx: [`${office}.spreadsheetml.sheet`, "Spreadsheet"], xlsm: ["application/vnd.ms-excel.sheet.macroenabled.12", "Spreadsheet"],
  xls: ["application/vnd.ms-excel", "Spreadsheet"], ods: [`${open}.spreadsheet`, "Spreadsheet"],
  pptx: [`${office}.presentationml.presentation`, "Slides"], ppt: ["application/vnd.ms-powerpoint", "Slides"], odp: [`${open}.presentation`, "Slides"],
  csv: ["text/csv", "Table"], md: ["text/markdown", "Text"], markdown: ["text/markdown", "Text"], txt: ["text/plain", "Text"],
};

/** What a file picker offers. A phone needs the pictures by their type, to offer its camera. */
export const accepted = Object.entries(types).map(([end, [mediaType, kind]]) => kind === "Picture" ? mediaType : `.${end}`).join();

type Named = { mediaType: string; filename?: string };
const typeOf = ({ mediaType, filename = "" }: Named) => {
  const type = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  const named = types[filename.split(".").at(-1)!.toLowerCase()];
  // A browser knows no type for some files, and says that a table is plain text.
  return named && (named[0].startsWith("text/") || !type || type === "application/octet-stream") ? named : Object.values(types).find(([each]) => each === type);
};
/** The type the assistant gets, or undefined for a file that it can't be given. */
export const mediaTypeOf = (file: Named) => typeOf(file)?.[0];
/** What kind of file it is, in a word. */
export const kindOf = (file: Named) => typeOf(file)?.[1] ?? "File";
export const isPicture = (file: Named) => kindOf(file) === "Picture";

export const filesOf = ({ parts }: UIMessage) => parts.filter((part): part is FileUIPart => part.type === "file");

/** Why a file, or a message with files, was not taken. Undefined when it is about something else. */
export function whyNot(error: unknown, name: string) {
  if (!(error instanceof LittleAgentError)) return;
  const { code, maxBytes, maxMessageBytes, maxBytesWithSha256 } = error;
  const most = maxBytesWithSha256 ?? maxBytes;
  switch (code) {
    case "unsupported_attachment_type": return `${name} can't read this kind of file.`;
    case "attachment_too_large": return maxMessageBytes !== undefined && (most === undefined || most >= maxMessageBytes)
      ? `That is too much for one message. All files together can have ${size(maxMessageBytes)}.` : `Too large${most === undefined ? "" : `. A file like this can have ${size(most)}`}.`;
    case "model_cannot_read_images": return `${name} can't look at pictures.`;
    case "model_cannot_read_pdfs": return `${name} can't read PDFs.`;
    case "attachments_unavailable": return `${name} can't take files.`;
  }
}

const size = (bytes: number) => bytes < 1_000_000 ? `${Math.floor(bytes / 1000)} KB` : `${Math.floor(bytes / 100_000) / 10} MB`;
