export const chatFileKinds = ["image", "pdf", "word", "sheet", "deck", "text", "other"] as const;
export type ChatFileKind = typeof chatFileKinds[number];

type DocumentType = {
  mediaType: string;
  kind: "word" | "sheet" | "deck" | "text";
  signature?: "ole" | "zip";
};

// Keep the accepted document types and upload advice keys aligned with the agents service.
const documents: Readonly<Record<string, DocumentType>> = {
  docx: { mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "word", signature: "zip" },
  doc: { mediaType: "application/msword", kind: "word", signature: "ole" },
  odt: { mediaType: "application/vnd.oasis.opendocument.text", kind: "word", signature: "zip" },
  xlsx: { mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "sheet", signature: "zip" },
  xlsm: { mediaType: "application/vnd.ms-excel.sheet.macroenabled.12", kind: "sheet", signature: "zip" },
  xls: { mediaType: "application/vnd.ms-excel", kind: "sheet", signature: "ole" },
  ods: { mediaType: "application/vnd.oasis.opendocument.spreadsheet", kind: "sheet", signature: "zip" },
  pptx: { mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "deck", signature: "zip" },
  ppt: { mediaType: "application/vnd.ms-powerpoint", kind: "deck", signature: "ole" },
  odp: { mediaType: "application/vnd.oasis.opendocument.presentation", kind: "deck", signature: "zip" },
  csv: { mediaType: "text/csv", kind: "text" },
  md: { mediaType: "text/markdown", kind: "text" },
  txt: { mediaType: "text/plain", kind: "text" },
};

export function chatDocumentType(filename?: string): DocumentType | undefined {
  const suffix = filename?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const extension = suffix === "markdown" ? "md" : suffix;
  return extension && Object.hasOwn(documents, extension) ? documents[extension] : undefined;
}

/** Any file can be sent. "other" is one that the agent opens in its shell instead of reading it in the message. */
export function chatFileKind(mediaType: string, filename?: string): ChatFileKind {
  const type = mediaType.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "application/pdf") return "pdf";
  if (type && ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type)) return "image";
  const kind = Object.values(documents).find(document => document.mediaType === type)?.kind;
  // The service uses the document extension when the browser supplies no recognized
  // MIME type or reports a more specific text format as plain text.
  return kind !== undefined && type !== "text/plain" ? kind : chatDocumentType(filename)?.kind ?? kind ?? "other";
}
