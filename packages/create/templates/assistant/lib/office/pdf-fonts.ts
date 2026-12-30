import type { FontFallbackConfig } from "@embedpdf/engines/pdfium";

const pair = (folder: string, name: string, ending: string) => ["Regular", "Bold"].map(weight => ({ url: `fonts-${folder}/fonts/${name}-${weight}.${ending}`, weight: weight === "Bold" ? 700 : 400 }));
const latin = pair("latin", "NotoSans", "ttf");

/** Letters for a PDF that doesn't bring its own, by the number that PDF programs have for a script. */
export const pdfFonts = {
  fonts: { 128: pair("jp", "NotoSansJP", "otf"), 129: pair("kr", "NotoSansKR", "otf"), 134: pair("sc", "NotoSansHans", "otf"), 136: pair("tc", "NotoSansHant", "otf"), 177: pair("hebrew", "NotoSansHebrew", "ttf"), 178: pair("arabic", "NotoNaskhArabic", "ttf"), 161: latin, 162: latin, 163: latin, 204: latin, 238: latin },
  defaultFont: latin,
} as FontFallbackConfig;
/** The same fonts, as the files that a page may ask for. */
export const pdfFontFiles = new Set([...Object.values(pdfFonts.fonts), pdfFonts.defaultFont].flat().map(each => (each as { url: string }).url));
