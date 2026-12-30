import { PdfiumNative, type FontFallbackConfig } from "@embedpdf/engines/pdfium";
import type { PdfAnnotationObject, PdfDocumentObject, PdfPageObject, PdfWidgetAnnoField, PdfWidgetAnnoObject } from "@embedpdf/models";
import { init } from "@embedpdf/pdfium";
import { fromBase64 } from "../live/bundles.ts";
import type { PdfMark, PdfState } from "../live/pdf.ts";
import { installed } from "./installed.ts";
import { pdfFonts } from "./pdf-fonts.ts";
import { isPlainLatin, lettered, type Lettered } from "./pdf-letters.ts";
import { Unreadable } from "./unreadable.ts";

// Puts what people wrote on a PDF into its file, with the program that also shows it. So it looks the same everywhere.

const fonts: FontFallbackConfig = { ...pdfFonts, fontLoader: path => installed(`@embedpdf/${path}`) ?? null };
let engine: Promise<PdfiumNative> | undefined;
const started = () => engine ??= init({ wasmBinary: installed("@embedpdf/pdfium/dist/pdfium.wasm")!.buffer }).then(program => new PdfiumNative(program, { fontFallback: fonts })).catch((error: unknown) => { engine = undefined; throw error; });

/** The viewer has days, and between the pages they are texts. */
export const withDays = (annotation: PdfMark["annotation"]) => ({ ...annotation, ...Object.fromEntries((["created", "modified"] as const).flatMap(name => typeof annotation[name] === "string" ? [[name, new Date(annotation[name])]] : [])) }) as unknown as PdfAnnotationObject;

/** Check boxes and choices have one box for each answer. */
const isToggle = (field: PdfWidgetAnnoField) => field.type === 2 || field.type === 3;
function answered({ field, exportValue }: PdfWidgetAnnoObject, value: string): PdfWidgetAnnoField {
  if ((field.type === 4 || field.type === 5) && "options" in field) return { ...field, value, options: field.options.map(each => ({ ...each, isSelected: each.label === value })) };
  return { ...field, value: field.type === 2 && value !== "Off" ? exportValue ?? "Yes" : value } as PdfWidgetAnnoField;
}

export async function markedPdf({ file, marks, fields }: PdfState): Promise<Uint8Array> {
  if (!Object.keys(marks).length && !Object.keys(fields).length) return file;
  const program = await started();
  let document: PdfDocumentObject;
  try { document = await program.openDocumentBuffer({ id: crypto.randomUUID(), content: new Uint8Array(file).buffer }).toPromise(); } catch { throw new Unreadable("This PDF can't be changed. It has a password, or it is damaged."); }
  const foreign: Lettered[] = [], letters = (box: { id: string; rect: { size: { width: number; height: number } } }, page: number, text: string, rest: Omit<Lettered, "id" | "page" | "text" | "width" | "height">) => { if (!isPlainLatin(text)) foreign.push({ id: box.id, page, text, ...box.rect.size, ...rest }); };
  try {
    const known = new Map<number, Promise<PdfAnnotationObject[]>>(), on = (page: PdfPageObject) => known.get(page.index) ?? known.set(page.index, program.getPageAnnotations(document, page).toPromise() as Promise<PdfAnnotationObject[]>).get(page.index)!;
    for (const [id, mark] of Object.entries(marks)) {
      if (!mark) {
        for (const page of document.pages) { const old = (await on(page)).find(each => each.id === id); if (old) { await program.removePageAnnotation(document, page, old).toPromise(); break; } }
        continue;
      }
      const page = document.pages[mark.annotation.pageIndex], annotation = withDays(mark.annotation);
      if (!page) continue;
      // One mark that can't be written doesn't keep the others out of the file.
      try {
        if ((await on(page)).some(each => each.id === id)) await program.updatePageAnnotation(document, page, annotation).toPromise();
        else await program.createPageAnnotation(document, page, annotation, mark.picture ? { data: fromBase64(mark.picture.data).buffer as ArrayBuffer, mimeType: mark.picture.mediaType } as never : undefined).toPromise();
        // Text that somebody turned keeps the look it got here.
        if (annotation.type === 3 && !annotation.rotation) letters(annotation, page.index, annotation.contents, { size: annotation.fontSize, ink: annotation.fontColor, paper: annotation.color ?? annotation.backgroundColor, edge: annotation.strokeColor, edgeWidth: annotation.strokeWidth, align: annotation.textAlign, isMiddle: annotation.verticalAlign === 1, isWrapped: true });
      } catch (error) { console.error("A mark on a PDF could not be saved.", error); }
    }
    if (Object.keys(fields).length) for (const page of document.pages) {
      const boxes = (await program.getPageAnnoWidgets(document, page).toPromise()), left = new Set(Object.keys(fields)), written: string[] = [];
      for (const box of boxes) {
        const { name } = box.field, value = fields[name];
        if (value === undefined || !left.has(name) && isToggle(box.field)) continue;
        const target = isToggle(box.field) ? boxes.find(each => each.field.name === name && each.exportValue === value) ?? box : box;
        left.delete(name);
        await program.setFormFieldState(document, page, target, answered(target, value)).toPromise();
        if (isToggle(target.field)) continue;
        written.push(target.id);
        const isWrapped = target.field.type === 6 && Boolean(target.field.flag & 4096);
        if (target.field.type !== 5) letters(target, page.index, value, { size: target.fontSize, ink: target.fontColor, paper: target.color, edge: target.strokeColor, edgeWidth: target.strokeWidth, isMiddle: !isWrapped, isWrapped });
      }
      if (written.length) await program.regenerateWidgetAppearances(document, page, written).toPromise();
    }
    const saved = new Uint8Array(await program.saveAsCopy(document).toPromise() as ArrayBuffer);
    return foreign.length ? await lettered(saved, foreign) : saved;
  } finally { await program.closeDocument(document).toPromise(); }
}
