import { LittleAgentError } from "@little-stack/littledb/agents/client";
import type { FileUIPart, UIMessage } from "ai";

const office = "application/vnd.openxmlformats-officedocument", open = "application/vnd.oasis.opendocument";

/** The files that the assistant reads with the message, by the end of their name. It opens any other file with a command. */
const types: Record<string, [mediaType: string, kind: string]> = {
  png: ["image/png", "Picture"], jpg: ["image/jpeg", "Picture"], jpeg: ["image/jpeg", "Picture"], webp: ["image/webp", "Picture"], gif: ["image/gif", "Picture"],
  pdf: ["application/pdf", "PDF"],
  docx: [`${office}.wordprocessingml.document`, "Document"], doc: ["application/msword", "Document"], odt: [`${open}.text`, "Document"],
  xlsx: [`${office}.spreadsheetml.sheet`, "Spreadsheet"], xlsm: ["application/vnd.ms-excel.sheet.macroenabled.12", "Spreadsheet"],
  xls: ["application/vnd.ms-excel", "Spreadsheet"], ods: [`${open}.spreadsheet`, "Spreadsheet"],
  pptx: [`${office}.presentationml.presentation`, "Slides"], ppt: ["application/vnd.ms-powerpoint", "Slides"], odp: [`${open}.presentation`, "Slides"],
  csv: ["text/csv", "Table"], md: ["text/markdown", "Text"], markdown: ["text/markdown", "Text"], txt: ["text/plain", "Text"],
};

type Named = { mediaType: string; filename?: string };
const typeOf = ({ mediaType, filename = "" }: Named) => {
  const type = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  const named = types[filename.split(".").at(-1)!.toLowerCase()];
  // A browser knows no type for some files, and says that a table is plain text.
  return named && (named[0].startsWith("text/") || !type || type === "application/octet-stream") ? named : Object.values(types).find(([each]) => each === type);
};
/** The type the assistant gets. */
export const mediaTypeOf = (file: Named) => typeOf(file)?.[0] ?? "application/octet-stream";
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

/** A file that the person gave. `inside` is a file in it, when it is a zip. */
export type GivenFile = { file: FileUIPart; inside?: string };
export const nameOf = ({ file, inside }: GivenFile) => inside?.split("/").at(-1) ?? file.filename ?? "File";

/**
 * A file of a conversation by the name that the assistant has for it: the one in the message, or its place in the
 * shell, such as /attachments/applicants.zip/Ada_CV.pdf.
 */
export function fileCalled(messages: UIMessage[], name: string): GivenFile | undefined {
  const files = messages.flatMap(filesOf), parts = name.split("/"), inShell = name.startsWith("/attachments/");
  const whole = files.findLast(({ filename }) => filename === name);
  if (whole) return { file: whole };
  for (const [at, part] of parts.entries()) {
    const inside = parts.slice(at + 1).join("/");
    // In the shell a second file with the same name has the start of its hash in its name, and the first one keeps it.
    const named = files.filter(({ filename }) => filename === part);
    const file = files.find(each => shellName(each) === part) ?? named.at(inShell ? 0 : -1);
    if (file && (!inside || /\.zip$/iu.test(part))) return { file, ...inside && { inside } };
  }
}
const shellName = ({ filename = "", url }: FileUIPart) => filename.replace(/(\.[^.]*)?$/u, `-${url.slice(url.lastIndexOf(":") + 1).slice(0, 8)}$1`);
