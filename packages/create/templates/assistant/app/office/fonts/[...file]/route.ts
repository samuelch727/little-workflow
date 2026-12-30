import { installed } from "@/lib/office/installed";
import { pdfFontFiles } from "@/lib/office/pdf-fonts";

/** The letters that a PDF can need and doesn't bring along, for the viewer. They are free fonts, so nobody has to sign in for them. */
export async function GET(_request: Request, { params }: { params: Promise<{ file: string[] }> }) {
  const file = (await params).file.join("/"), font = pdfFontFiles.has(file) ? installed(`@embedpdf/${file}`) : undefined;
  if (!font) return new Response("There is no such font.", { status: 404 });
  return new Response(font, { headers: { "content-type": file.endsWith(".otf") ? "font/otf" : "font/ttf", "cache-control": "public, max-age=604800" } });
}
