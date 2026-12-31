import type { PdfEngine } from "@embedpdf/models";
import { createPdfiumEngine } from "@embedpdf/engines/pdfium-worker-engine";
import { pdfFonts } from "@/lib/office/pdf-fonts";
import { canvasOf, pageWidth, type Pages } from "./pages";

let engine: PdfEngine<Blob> | undefined;

/** The pages of a PDF, with what people wrote and marked on them. */
export async function pdfPages(file: Uint8Array): Promise<Pages> {
  const program = new URL("@embedpdf/pdfium/pdfium.wasm", import.meta.url).href;
  engine ??= createPdfiumEngine(new URL(program, location.href).href, { fontFallback: { ...pdfFonts, baseUrl: `${location.origin}/office/fonts` } });
  const pdf = await engine.openDocumentBuffer({ id: crypto.randomUUID(), content: file.slice().buffer }).toPromise();
  return {
    count: pdf.pageCount, name: number => `Page ${number}`,
    page: async number => { const page = pdf.pages[number - 1]!; return canvasOf(await engine!.renderPage(pdf, page, { scaleFactor: pageWidth / page.size.width, withAnnotations: true, withForms: true }).toPromise()); },
    close: () => void engine!.closeDocument(pdf),
  };
}
