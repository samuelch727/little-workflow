import { documentKind, documentType, type DocumentKind } from "./document-kinds.ts";

// What pages, databases and the assistant have of a photo or another file that somebody put into a form of a page. The
// file itself is in `page-files.ts`.

export type FileRef = { id: string; name: string; type: string; size: number };

export const isFileId = (text: string) => /^file_[0-9a-f]{32}$/u.test(text);
/** Every file that a text names. */
export const fileIds = (text: string) => [...new Set(text.match(/\bfile_[0-9a-f]{32}\b/gu))];

const isRef = (value: unknown): value is FileRef => value !== null && typeof value === "object" && "id" in value && typeof value.id === "string" && isFileId(value.id) && "name" in value && typeof value.name === "string";

/** The files in one cell of a database: a list of them, one of them, or the text of either. */
export function filesIn(value: unknown): FileRef[] {
  if (typeof value === "string") {
    if (!/^\s*[[{]/u.test(value) || !fileIds(value).length) return [];
    try { value = JSON.parse(value); } catch { return []; }
  }
  const list = Array.isArray(value) ? value : [value];
  return list.every(isRef) ? list : [];
}

/** What people read in place of that. */
export const fileNames = (value: unknown) => filesIn(value).map(({ name }) => name).join(", ");

/** What is in a file goes by its type, because a name can say anything. A page can leave the type out. */
export const kindOfFile = ({ name, type = documentType(name) }: Pick<FileRef, "name"> & Partial<FileRef>): DocumentKind | undefined =>
  type.startsWith("image/") ? "picture" : type === "application/pdf" ? "pdf" : type === documentType(name) ? documentKind(name) : undefined;

/** Where the browser gets a file. */
export const fileAddress = (id: string, download = false) => `/api/files/${id}${download ? "?download" : ""}`;
