import { ops, PDF, PdfArray, PdfDict, PdfName, PdfNumber, PdfRef, PdfStream, PdfString, type EmbeddedFont } from "@libpdf/core";
import { installed } from "./installed.ts";

/** A box with text in a PDF. Colors are like `#1f2937`, or `transparent`. A size of 0 means: as big as the box allows. */
export type Lettered = { id: string; page: number; text: string; width: number; height: number; size: number; ink?: string; paper?: string; edge?: string; edgeWidth?: number; align?: number; isMiddle: boolean; isWrapped: boolean };

/** Whether every PDF program has these letters. Any others have to come with the file. */
export const isPlainLatin = (text: string) => /^[\s\u0020-\u007e\u00a0-\u00ff]*$/u.test(text);

const files: Record<string, string> = { latin: "NotoSans-Regular.ttf", tc: "NotoSansHant-Regular.otf", sc: "NotoSansHans-Regular.otf", jp: "NotoSansJP-Regular.otf", kr: "NotoSansKR-Regular.otf" };
const known = new Map<string, { file: Uint8Array; font: EmbeddedFont }>();
let reader: PDF | undefined;
/** A font with all of its letters, to look up which it has. */
function whole(name: string) {
  const file = known.get(name)?.file ?? installed(`@embedpdf/fonts-${name}/fonts/${files[name]}`)!;
  return known.get(name) ?? known.set(name, { file, font: (reader ??= PDF.create()).embedFont(file) }).get(name)!;
}
const colorOf = (value: string | undefined) => value && /^#[0-9a-f]{6}$/iu.test(value) ? [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16) / 255) as [number, number, number] : undefined;
const spacing = 1.2;

/** Writes text that the usual fonts don't have, such as Chinese, together with the letters it needs. So every program shows it. */
export async function lettered(file: Uint8Array, boxes: Lettered[]): Promise<Uint8Array> {
  const pdf = await PDF.load(file), fonts = new Map<string, EmbeddedFont>(), texts = new Map<string, string>();
  const nameFor = ({ text }: Lettered) => { const letters = text.replace(/\s/gu, ""); return Object.keys(files).find(name => whole(name).font.canEncode(letters)) ?? "tc"; };
  for (const box of boxes) { const name = nameFor(box); texts.set(name, (texts.get(name) ?? "") + box.text); }
  for (const [name, text] of texts) { const { file, font } = whole(name); fonts.set(name, pdf.embedFont(onlyWith(file, new Set(font.encodeTextToGids(text))))); }
  for (const [number, here] of Map.groupBy(boxes, box => box.page)) {
    const list = pdf.getPage(number)?.dict.getArray("Annots"), all = new Map<string, PdfDict>();
    for (let at = 0; list && at < list.length; at++) { const entry = list.at(at), annotation = entry instanceof PdfRef ? pdf.getObject(entry) : entry; if (annotation instanceof PdfDict) all.set(annotation.getString("NM")?.asString() ?? "", annotation); }
    for (const box of here) all.get(box.id)?.set("AP", PdfDict.of({ N: pdf.register(drawn(box, fonts.get(nameFor(box))!, font => pdf.fonts.getRef(font))) }));
  }
  return pdf.save({ subsetFonts: true });
}

function drawn({ text, width, height, size, ink, paper, edge, edgeWidth = 0, align = 0, isMiddle, isWrapped }: Lettered, font: EmbeddedFont, refOf: (font: EmbeddedFont) => PdfRef): PdfStream {
  const margin = edgeWidth + 2, room = width - 2 * margin, whole = text.replace(/\r\n?/gu, "\n");
  let letters = size;
  if (!letters) {
    letters = isWrapped ? 12 : Math.min(height * 0.64, 40);
    if (!isWrapped) letters = Math.max(4, Math.min(letters, letters * room / Math.max(1, font.getTextWidth(whole, letters))));
  }
  const lines = isWrapped ? whole.split("\n").flatMap(line => wrapped(line, room, part => font.getTextWidth(part, letters))) : [whole.replaceAll("\n", " ")];
  const tall = lines.length * letters * spacing, first = (isMiddle ? (height + tall) / 2 : height - margin) - letters * 0.98;
  const paperColor = colorOf(paper), edgeColor = colorOf(edge), inkColor = colorOf(ink) ?? [0, 0, 0] as const;
  const drawing = [
    ops.pushGraphicsState(),
    ...paperColor ? [ops.setNonStrokingRGB(...paperColor), ops.rectangle(0, 0, width, height), ops.fill()] : [],
    ...edgeColor && edgeWidth ? [ops.setStrokingRGB(...edgeColor), ops.setLineWidth(edgeWidth), ops.rectangle(edgeWidth / 2, edgeWidth / 2, width - edgeWidth, height - edgeWidth), ops.stroke()] : [],
    ops.rectangle(edgeWidth, edgeWidth, width - 2 * edgeWidth, height - 2 * edgeWidth), ops.clip(), ops.endPath(),
    ops.beginText(), ops.setFont("F0", letters), ops.setNonStrokingRGB(...inkColor),
    ...lines.flatMap((line, at) => [ops.setTextMatrix(1, 0, 0, 1, margin + (room - font.getTextWidth(line, letters)) * (align === 1 ? 0.5 : align === 2 ? 1 : 0), first - at * letters * spacing), ops.showText(PdfString.fromBytes(Uint8Array.from(font.encodeTextToGids(line).flatMap(glyph => [glyph >> 8, glyph & 255]))))]),
    ops.endText(), ops.popGraphicsState(),
  ];
  return new PdfStream([["Type", PdfName.of("XObject")], ["Subtype", PdfName.of("Form")], ["BBox", PdfArray.of(...[0, 0, width, height].map(each => PdfNumber.of(each)))], ["Resources", PdfDict.of({ Font: PdfDict.of({ F0: refOf(font) }) })]], new TextEncoder().encode(drawing.map(each => each.toString()).join("\n")));
}

/** Breaks a line between words, and between Chinese signs. */
function wrapped(line: string, room: number, widthOf: (text: string) => number): string[] {
  const lines: string[] = [];
  let now = "";
  for (const part of line.match(/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|[^\s\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+\s*|\s+/gu) ?? [""]) {
    if (now && widthOf((now + part).trimEnd()) > room) { lines.push(now.trimEnd()); now = ""; }
    now += part;
  }
  return [...lines, now];
}

/** The library cuts a font down to the letters that are used, but only one of the older kind. In the other kind every letter here is emptied that is not used, so that it packs to almost nothing. */
function onlyWith(font: Uint8Array, used: Set<number>): Uint8Array {
  const copy = font.slice(), view = new DataView(copy.buffer);
  if (view.getUint32(0) !== 0x4f54544f) return font;
  let at = 0;
  for (let table = 0; table < view.getUint16(4); table++) {
    const entry = 12 + table * 16, name = String.fromCharCode(...copy.subarray(entry, entry + 4)), from = view.getUint32(entry + 8);
    if (name === "CFF ") at = from; else if (name === "GSUB" || name === "GPOS" || name === "vmtx" || name === "VORG") copy.fill(0, from, from + view.getUint32(entry + 12));
  }
  // An index is a count, the size of an offset, the offsets, and then what they point to.
  const index = (from: number) => {
    const count = view.getUint16(from), size = count ? copy[from + 2]! : 0, data = from + 2 + (count ? 1 + (count + 1) * size : 0) - 1;
    const offset = (item: number) => { let value = 0; for (let byte = 0; byte < size; byte++) value = value * 256 + copy[from + 3 + item * size + byte]!; return data + value; };
    return { count, offset, end: count ? offset(count) : from + 2 };
  };
  const top = index(index(at + copy[at + 2]!).end), letters = index(at + numberIn(copy.subarray(top.offset(0), top.offset(1)), 17));
  for (let glyph = 1; glyph < letters.count; glyph++) if (!used.has(glyph)) { const from = letters.offset(glyph); copy.fill(0, from, letters.offset(glyph + 1)); copy[from] = 14; }
  return copy;
}
/** The number in front of an operator in a CFF dictionary. */
function numberIn(dictionary: Uint8Array, operator: number): number {
  let last = 0;
  for (let at = 0; at < dictionary.length;) {
    const byte = dictionary[at]!;
    if (byte === 29) { last = new DataView(dictionary.buffer, dictionary.byteOffset + at + 1, 4).getInt32(0); at += 5; }
    else if (byte === 28) { last = dictionary[at + 1]! * 256 + dictionary[at + 2]!; at += 3; }
    else if (byte === 30) { at++; while ((dictionary[at]! & 15) !== 15) at++; at++; }
    else if (byte >= 247) { last = byte < 251 ? (byte - 247) * 256 + dictionary[at + 1]! + 108 : -(byte - 251) * 256 - dictionary[at + 1]! - 108; at += 2; }
    else if (byte >= 32) { last = byte - 139; at++; }
    else { if (byte === operator) return last; at += byte === 12 ? 2 : 1; }
  }
  return 0;
}
