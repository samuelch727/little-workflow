import { documentKind } from "../document-kinds.ts";
import type { BundleDifference } from "./bundles.ts";
import type { PdfDifference, PdfState } from "./pdf.ts";
import type { SheetDifference, SheetState } from "./sheet.ts";
import type { SlidesState } from "./slides.ts";
import type { WordState } from "./word.ts";

/** Ids that a merge changed, because two people made something new with the same id. By the part of the file they are in. */
export type Names = Map<string, Map<string, string>>;

/**
 * What live editing has to know about a kind of document. A state never changes: a change makes a new one. The browser and
 * the server use the same code, so the same changes give the same state in every place.
 */
export type LiveKind<State = unknown, Difference = unknown> = {
  name: LiveName;
  read(bytes: Uint8Array): State | Promise<State>;
  /** The file. A PDF gets its marks from `markedPdf`, because that needs a program that only the server has. */
  write(state: State): Uint8Array | Promise<Uint8Array>;
  /** What `mine` and `theirs` made of `base`, together. `version` goes into the ids of what is new in both. */
  merge(base: State, mine: State, theirs: State, version: string, names?: Names): State;
  /** `next`, which came out of a file, with the ids that `base` has for the same things. */
  align(base: State, next: State, version: string): State;
  /** `now` with what this tab did after `saved`. Without it the document of the tab takes the place of `now`. */
  again?(saved: State, current: State, now: State): State;
  /** Puts the ids that a merge gave out into older states. */
  renamed?(states: State[], names: Names): State[];
  /** What is sent to the others. Nothing when the two are the same. */
  difference(before: State, after: State): Difference | undefined;
  changed(before: State, difference: Difference): State;
};

export type LiveName = "word" | "sheet" | "slides" | "markdown" | "pdf";
/** Whether several people can change a file with this name at the same time. */
export const kindOfRoom = (name: string): LiveName | undefined => { const kind = documentKind(name); return kind === "word" || kind === "sheet" || kind === "slides" || kind === "markdown" || kind === "pdf" ? kind : undefined; };
/** Each editor's code is big, so it is loaded only for its own kind. */
export async function liveKind(name: LiveName): Promise<LiveKind> {
  if (name === "word") {
    const { alignWord, readWordFile, writeWordFile, mergeWord, renamedWord, wordDifference, changedWord } = await import("./word.ts");
    return { name, read: readWordFile, write: writeWordFile, merge: mergeWord, align: alignWord, renamed: renamedWord, difference: wordDifference, changed: changedWord } satisfies LiveKind<WordState, BundleDifference> as LiveKind;
  }
  if (name === "sheet") {
    const { againOnSheet, alignSheet, changedOps, mergeSheets, readSheetFile, sheetDifference, writeSheetFile } = await import("./sheet.ts");
    return { name, read: readSheetFile, write: writeSheetFile, merge: mergeSheets, align: alignSheet, again: againOnSheet, difference: sheetDifference, changed: changedOps } satisfies LiveKind<SheetState, SheetDifference> as LiveKind;
  }
  if (name === "slides") {
    const { alignSlides, readSlidesFile, writeSlidesFile, mergeSlides, renamedSlides, slidesDifference, changedSlides } = await import("./slides.ts");
    return { name, read: readSlidesFile, write: writeSlidesFile, merge: mergeSlides, align: alignSlides, renamed: renamedSlides, difference: slidesDifference, changed: changedSlides } satisfies LiveKind<SlidesState, BundleDifference> as LiveKind;
  }
  if (name === "pdf") {
    const { changedPdf, mergePdf, pdfDifference, readPdfFile } = await import("./pdf.ts");
    return { name, read: readPdfFile, write: ({ file }) => file, merge: mergePdf, align: (_, next) => next, again: (saved, current, now) => mergePdf(saved, current, now), difference: pdfDifference, changed: changedPdf } satisfies LiveKind<PdfState, PdfDifference> as LiveKind;
  }
  const { markdownKind } = await import("./markdown.ts");
  return markdownKind as LiveKind;
}
