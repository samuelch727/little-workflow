import { unzipSync, type UnzipFileInfo } from "fflate";
import { mostBytes } from "./document-kinds.ts";
import { Unreadable } from "./office/unreadable.ts";

// Files in a zip, for the server, the assistant and the page. A file in a zip is written as applicants.zip/Ada_CV.pdf.

/** Goes through a zip without opening what is in it. `wanted` says which files to open. */
function open(zip: Uint8Array, wanted: (file: UnzipFileInfo) => boolean) {
  try { return unzipSync(zip, { filter: wanted }); } catch { throw new Unreadable("This zip can't be opened. It may be damaged or locked with a password."); }
}

/** A Mac adds these to each zip. Nobody knows that they are there. */
const isHidden = (name: string) => name.split("/").some(part => part.startsWith(".") || part === "__MACOSX");

/** The names of the files in a zip, in their order there. */
export function namesInZip(zip: Uint8Array) {
  const names: string[] = [];
  open(zip, ({ name }) => { if (!name.endsWith("/") && !isHidden(name)) names.push(name); return false; });
  return names;
}

/** One file of a zip. Only this one is opened, because all of them can be too much at once. */
export function fileInZip(zip: Uint8Array, wanted: string): Uint8Array<ArrayBuffer> {
  let size: number | undefined;
  const files = open(zip, ({ name, originalSize }) => { if (name !== wanted) return false; size = originalSize; return originalSize <= mostBytes; });
  if (size === undefined) throw new Unreadable(`There is no file "${wanted}" in this zip.`);
  if (!files[wanted]) throw new Unreadable(`This file is larger than ${mostBytes / 1_000_000} MB.`);
  return new Uint8Array(files[wanted]);
}

export const isZip = (name: string) => /\.zip$/iu.test(name);
