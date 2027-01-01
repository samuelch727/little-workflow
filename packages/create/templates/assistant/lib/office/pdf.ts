import { PDF, rgb, StandardFonts, type FormField, type PDFPage } from "@libpdf/core";
import { installed } from "./installed.ts";
import { hex, type Picture } from "./package.ts";
import { sizeOfPicture } from "./picture.ts";
import { Unreadable } from "./unreadable.ts";

// PDF files, on the server: their words and forms, and the pages in them.

/** Pages are written as people write them: "2", "1-3, 5". Places are in hundredths of the page, from its left and its top. */
export type PdfChange =
  | { fill: Record<string, string | boolean | string[]> }
  | { flatten: true }
  | { pages: string }
  | { removePages: string }
  | { rotate: string; by: 90 | 180 | 270 }
  | { append: string; pages?: string; after?: number }
  | { highlight: string; page?: number; color?: string; note?: string }
  | { note: string; page: number; x: number; y: number }
  | { text: string; page: number; x: number; y: number; size?: number; color?: string; width?: number }
  | { picture: string; page: number; x: number; y: number; width?: number };

async function open(bytes: Uint8Array) {
  let pdf: PDF;
  try { pdf = await PDF.load(bytes); } catch { throw new Unreadable("This file can't be opened as a PDF."); }
  if (pdf.isEncrypted && !pdf.isAuthenticated) throw new Unreadable("This PDF is locked with a password. Save it again without the password.");
  return pdf;
}

/** The numbers of the pages, from 0, in the order they were written. */
function pagesOf(text: string, count: number) {
  return text.split(",").flatMap(part => {
    const [, from, to] = /^\s*(\d+)(?:\s*(?:-|–|to)\s*(\d+|end|last))?\s*$/u.exec(part) ?? [], first = Number(from), last = to === undefined ? first : /^\d/u.test(to) ? Number(to) : count;
    if (!first || first > count || last > count || !last) throw new Unreadable(`"${part.trim()}" are not pages of this PDF. It has ${count}. Write them as "1-3, 5".`);
    return Array.from({ length: Math.abs(last - first) + 1 }, (_, at) => (last >= first ? first + at : first - at) - 1);
  });
}
const pageAt = (pdf: PDF, number: number): PDFPage => { const page = pdf.getPage(number - 1); if (!page) throw new Unreadable(`There is no page ${number}. The PDF has ${pdf.getPageCount()}.`); return page; };
const colorOf = (color: string) => { const [red, green, blue] = hex(color).match(/../gu)!.map(each => parseInt(each, 16) / 255); return rgb(red!, green!, blue!); };

const kinds: Record<string, string> = { text: "text", checkbox: "yes or no", radio: "one of", dropdown: "one of", listbox: "some of", signature: "signature", button: "button" };
type Choice = { getOptions(): (string | { value: string; display: string })[]; getValue(): unknown };
function describe(field: FormField) {
  const options = "getOptions" in field ? (field as unknown as Choice).getOptions().map(each => typeof each === "string" ? each : each.display || each.value) : [];
  const value = "isChecked" in field ? (field as unknown as { isChecked(): boolean }).isChecked() ? "yes" : "no" : "getValue" in field ? (field as unknown as Choice).getValue() : undefined;
  return `- "${field.name}" (${kinds[field.type] ?? field.type}${options.length ? ` ${options.map(each => `"${each}"`).join(", ")}` : ""}${field.isReadOnly() ? ", locked" : ""}): ${Array.isArray(value) ? value.join(", ") : value || "empty"}`;
}

/** What stands for a page without words. */
export const onlyPicture = "(No text. It is a picture, such as a scan.)";

/** The words of a PDF with its form, page by page. */
export async function pdfText(bytes: Uint8Array, { pages, most = 40_000 }: { pages?: string; most?: number } = {}) {
  const pdf = await open(bytes), count = pdf.getPageCount(), wanted = pages === undefined ? Array.from({ length: count }, (_, at) => at) : pagesOf(pages, count);
  const lines = [`${count} ${count === 1 ? "page" : "pages"}.`];
  const fields = pdf.getForm()?.getFields() ?? [];
  if (fields.length) lines.push(`\n## Form\n${fields.map(describe).join("\n")}`);
  let length = lines.join("\n").length;
  for (const at of wanted) {
    const page = pageAt(pdf, at + 1), notes = page.getAnnotations().filter(each => !/^(?:Widget|Link|Popup)$/u.test(each.type) && each.contents);
    const text = page.extractText().text.trim();
    const part = `\n## Page ${at + 1}\n${text || onlyPicture}${notes.map(each => `\n[${each.type}: ${each.contents}]`).join("")}`;
    length += part.length;
    if (length > most && at !== wanted[0]) { lines.push(`\nIt goes on. Read the rest with \`pages\`, such as "${at + 1}-${Math.min(count, at + 20)}".`); break; }
    lines.push(part);
  }
  return lines.join("\n");
}
export const countPages = async (bytes: Uint8Array) => (await open(bytes)).getPageCount();

/** PDF's own letters are only the Western ones. The others come with the viewer. */
function fontFor(pdf: PDF, text: string) {
  if (/^[\t\n\u0020-\u007e\u00a0-\u00ff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]*$/u.test(text)) return StandardFonts.Helvetica;
  const file = /[\u3040-\u30ff]/u.test(text) ? "fonts-jp/fonts/NotoSansJP-Regular.otf" : /[\uac00-\ud7af]/u.test(text) ? "fonts-kr/fonts/NotoSansKR-Regular.otf" : /[\u0590-\u05ff]/u.test(text) ? "fonts-hebrew/fonts/NotoSansHebrew-Regular.ttf"
    : /[\u0600-\u06ff]/u.test(text) ? "fonts-arabic/fonts/NotoNaskhArabic-Regular.ttf" : /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(text) ? "fonts-tc/fonts/NotoSansHant-Regular.otf" : "fonts-latin/fonts/NotoSans-Regular.ttf";
  const font = installed(`@embedpdf/${file}`);
  if (!font) throw new Unreadable("The letters of this text can't be written into a PDF here.");
  return pdf.embedFont(font);
}

export type Found = { picture?: (name: string) => Picture; pdf?: (name: string) => Uint8Array };

export async function changePdf(bytes: Uint8Array, changes: PdfChange[], find: Found = {}): Promise<Uint8Array> {
  let pdf = await open(bytes);
  for (const change of changes) {
    const count = pdf.getPageCount();
    if ("fill" in change) {
      const form = pdf.getForm(), names = form?.getFieldNames() ?? [];
      if (!form || !names.length) throw new Unreadable("This PDF has no form to fill in. Put text on the page with `text`, `page`, `x` and `y`.");
      const unknown = Object.keys(change.fill).filter(name => !names.includes(name));
      if (unknown.length) throw new Unreadable(`The form has no ${unknown.map(name => `"${name}"`).join(", ")}. Its fields: ${names.map(name => `"${name}"`).join(", ")}.`);
      for (const [name, value] of Object.entries(change.fill)) {
        const field = form.getField(name)!;
        if (field.isReadOnly()) throw new Unreadable(`"${name}" is locked in this form.`);
        // The value that a choice has in the file can be another than the one that people read.
        const options = field.type === "dropdown" || field.type === "listbox" ? (field as unknown as { getOptions(): { value: string; display: string }[] }).getOptions() : [];
        const own = (each: string) => options.find(option => option.display === each || option.value === each)?.value ?? each;
        try { form.fill({ [name]: field.type === "checkbox" && typeof value === "string" && /^(?:yes|true|on|x|no|false|off)$/iu.test(value) ? /^(?:yes|true|on|x)$/iu.test(value) : Array.isArray(value) ? value.map(own) : typeof value === "string" ? own(value) : value }); }
        catch (error) { throw new Unreadable(`"${name}" can't have ${JSON.stringify(value)}: ${error instanceof Error ? error.message : String(error)}`); }
      }
      form.updateAppearances();
    } else if ("flatten" in change) pdf.flattenAll();
    else if ("append" in change) {
      const other = await open(find.pdf ? find.pdf(change.append) : missing()), wanted = change.pages === undefined ? other.getPages().map((_, at) => at) : pagesOf(change.pages, other.getPageCount());
      await pdf.copyPagesFrom(other, wanted, { insertAt: change.after ?? count });
    } else if ("removePages" in change) {
      const gone = [...new Set(pagesOf(change.removePages, count))].sort((a, b) => b - a);
      if (gone.length === count) throw new Unreadable("A PDF keeps at least one page.");
      for (const at of gone) pdf.removePage(at);
    } else if ("rotate" in change) for (const at of new Set(pagesOf(change.rotate, count))) { const page = pageAt(pdf, at + 1); page.setRotation((page.rotation + change.by) % 360 as 0 | 90 | 180 | 270); }
    else if ("highlight" in change) {
      let found = 0;
      for (const page of change.page === undefined ? pdf.getPages() : [pageAt(pdf, change.page)]) for (const { bbox: { x, y, width, height } } of page.findText(change.highlight, { caseSensitive: false })) {
        page.addHighlightAnnotation({ rects: [{ x, y, width, height }], color: colorOf(change.color ?? "#ffe066"), ...change.note && { contents: change.note } });
        found++;
      }
      if (!found) throw new Unreadable(`"${change.highlight}" is not in the PDF. A line that breaks ends the words, so take fewer.`);
    } else if ("pages" in change) pdf = await pdf.extractPages(pagesOf(change.pages, count));
    else {
      const page = pageAt(pdf, change.page), left = change.x / 100 * page.width, top = page.height - change.y / 100 * page.height;
      if ("note" in change) page.addTextAnnotation({ rect: { x: left, y: top - 20, width: 20, height: 20 }, contents: change.note, color: colorOf("#ffe066") });
      else if ("text" in change) {
        const size = change.size ?? 11;
        page.drawText(change.text, { x: left, y: top - size, size, font: fontFor(pdf, change.text), color: colorOf(change.color ?? "#111827"), ...change.width !== undefined && { maxWidth: change.width / 100 * page.width }, lineHeight: size * 1.3 });
      } else {
        const picture = (find.picture ?? missing)(change.picture), { width, height } = sizeOfPicture(picture.data), wide = (change.width ?? 30) / 100 * page.width, tall = wide * height / width;
        page.drawImage(pdf.embedImage(picture.data), { x: left, y: top - tall, width: wide, height: tall });
      }
    }
  }
  return pdf.save({ subsetFonts: true });
}
function missing(): never { throw new Unreadable("There is no such document here."); }

/** One PDF from others and from pictures, each of which gets a page. */
export async function makePdf(parts: ({ pdf: Uint8Array; pages?: string } | { picture: Picture })[]): Promise<Uint8Array> {
  const pdf = PDF.create();
  for (const part of parts) {
    if ("pdf" in part) { const other = await open(part.pdf); await pdf.copyPagesFrom(other, part.pages === undefined ? other.getPages().map((_, at) => at) : pagesOf(part.pages, other.getPageCount())); continue; }
    const { width, height } = sizeOfPicture(part.picture.data), page = pdf.addPage({ size: "a4", orientation: width > height ? "landscape" : "portrait" });
    const scale = Math.min((page.width - 48) / width, (page.height - 48) / height), wide = width * scale, tall = height * scale;
    page.drawImage(pdf.embedImage(part.picture.data), { x: (page.width - wide) / 2, y: (page.height - tall) / 2, width: wide, height: tall });
  }
  if (!pdf.getPageCount()) throw new Unreadable("A PDF needs at least one page.");
  return pdf.save({ subsetFonts: true });
}
