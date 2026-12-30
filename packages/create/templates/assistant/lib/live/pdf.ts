import { fromBase64, toBase64 } from "./bundles.ts";

// A PDF that several people read and mark at the same time. The file stays as it is while it is open. What people do is a
// list of marks and of answers in its form, and the app puts them into the file when it saves it.

/** A mark as the viewer has it: a highlight, a note, a drawing, a signature. Its days are texts. */
export type PdfAnnotation = { id: string; type: number; pageIndex: number; [name: string]: unknown };
export type PdfMark = { annotation: PdfAnnotation; picture?: { data: string; mediaType: string } };
/** What is not in `marks` or `fields` is as the file has it. Null is a mark that somebody took away. */
export type PdfState = { file: Uint8Array; marks: Readonly<Record<string, PdfMark | null>>; fields: Readonly<Record<string, string>> };
type Changes<Value> = { [name: string]: Value };
export type PdfDifference = { file?: string; marks?: Changes<PdfMark | null>; fields?: Changes<string>; /** These are as in the file again. */ without?: { marks?: string[]; fields?: string[] } };

export const readPdfFile = (file: Uint8Array): PdfState => ({ file, marks: {}, fields: {} });

export const isSameMark = (one: unknown, other: unknown) => one === other || JSON.stringify(one) === JSON.stringify(other);

/** What `mine` did to `base`, done to `theirs`. Whoever changed the same mark last has it. */
function together<Value>(base: Changes<Value>, mine: Changes<Value>, theirs: Changes<Value>): Changes<Value> {
  if (mine === base) return theirs;
  const next = { ...theirs };
  for (const name of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (isSameMark(base[name], mine[name])) continue;
    if (Object.hasOwn(mine, name)) next[name] = mine[name]!; else delete next[name];
  }
  return next;
}
export const mergePdf = (base: PdfState, mine: PdfState, theirs: PdfState): PdfState => ({ file: mine.file === base.file ? theirs.file : mine.file, marks: together(base.marks, mine.marks, theirs.marks), fields: together(base.fields, mine.fields, theirs.fields) });

function differenceOf<Value>(before: Changes<Value>, after: Changes<Value>) {
  const changed = Object.entries(after).filter(([name, value]) => !Object.hasOwn(before, name) || !isSameMark(before[name], value)), gone = Object.keys(before).filter(name => !Object.hasOwn(after, name));
  return { changed: changed.length ? Object.fromEntries(changed) : undefined, gone: gone.length ? gone : undefined };
}
export function pdfDifference(before: PdfState, after: PdfState): PdfDifference | undefined {
  const marks = differenceOf(before.marks, after.marks), fields = differenceOf(before.fields, after.fields);
  const difference: PdfDifference = { ...after.file !== before.file && { file: toBase64(after.file) }, ...marks.changed && { marks: marks.changed }, ...fields.changed && { fields: fields.changed }, ...(marks.gone || fields.gone) && { without: { ...marks.gone && { marks: marks.gone }, ...fields.gone && { fields: fields.gone } } } };
  return Object.keys(difference).length ? difference : undefined;
}
const changedBy = <Value>(before: Changes<Value>, changed: Changes<Value> = {}, gone: string[] = []): Changes<Value> => Object.fromEntries(Object.entries({ ...before, ...changed }).filter(([name]) => !gone.includes(name)));
export const changedPdf = (before: PdfState, { file, marks, fields, without }: PdfDifference): PdfState => ({ file: file === undefined ? before.file : fromBase64(file), marks: changedBy(before.marks, marks, without?.marks), fields: changedBy(before.fields, fields, without?.fields) });
