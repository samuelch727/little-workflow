import { marked, type Token, type Tokens } from "marked";
import { chartPart, type Chart } from "./chart.ts";
import { add, all, attribute, drop, escaped, hex, insert, isNamed, kid, kids, make, OfficeFile, parse, putIn, setAll, type Element, type Picture } from "./package.ts";
import { sizeOfPicture } from "./picture.ts";
import { Unreadable } from "./unreadable.ts";
import { blankWord, wordStyles } from "./word-blank.ts";

// Word documents. The assistant reads one as numbered blocks of Markdown, and changes it by those numbers.

/** Twentieths of a point, which is what Word counts in. */
const cm = 567;
/** What pictures count in. */
const emu = 360_000;

const paragraphOrder = ["pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl", "numPr", "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens", "kinsoku", "wordWrap", "overflowPunct", "topLinePunct", "autoSpaceDE", "autoSpaceDN", "bidi", "adjustRightInd", "snapToGrid", "spacing", "ind", "contextualSpacing", "mirrorIndents", "suppressOverlap", "jc", "textDirection", "textAlignment", "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr", "sectPr", "pPrChange"];
const runOrder = ["rStyle", "rFonts", "b", "bCs", "i", "iCs", "caps", "smallCaps", "strike", "dstrike", "outline", "shadow", "emboss", "imprint", "noProof", "snapToGrid", "vanish", "webHidden", "color", "spacing", "w", "kern", "position", "sz", "szCs", "highlight", "u", "effect", "bdr", "shd", "fitText", "vertAlign", "rtl", "cs", "em", "lang", "eastAsianLayout", "specVanish", "oMath"];
const sectionOrder = ["headerReference", "footerReference", "footnotePr", "endnotePr", "type", "pgSz", "pgMar", "paperSrc", "pgBorders", "lnNumType", "pgNumType", "cols", "formProt", "vAlign", "noEndnote", "titlePg", "textDirection", "bidi", "rtlGutter", "docGrid"];

export type BlockFormat = {
  style?: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; color?: string; highlight?: string; size?: number; font?: string;
  align?: "left" | "center" | "right" | "justify"; list?: "bullets" | "numbers" | "none"; spaceBefore?: number; spaceAfter?: number; lineSpacing?: number; indent?: number; newPage?: boolean;
};
export type PageSetup = { size?: "A4" | "Letter" | "A3" | "A5" | "Legal"; landscape?: boolean; margins?: number; header?: string; footer?: string; pageNumbers?: boolean };
/** What the assistant and the person's own buttons can do. Numbers are those of the blocks as they were read. */
export type WordChange =
  | { replace: string; with: string; block?: number; all?: boolean }
  | { block: number; to?: number; markdown: string }
  | { after: number; markdown?: string; picture?: string; chart?: Chart; width?: number }
  | { delete: number; to?: number }
  | { format: BlockFormat; block: number; to?: number }
  | { table: number; row?: number; column?: number; text?: string; format?: BlockFormat; addRow?: string[]; addColumn?: string[]; deleteRow?: number; deleteColumn?: number }
  | { page: PageSetup };

export type FindPicture = (name: string) => Picture;

export function readWord(bytes: Uint8Array) {
  const file = open(bytes);
  const styles = namesOfStyles(file);
  return blocksOf(file).map((block, at) => ({ number: at + 1, ...describe(file, styles, block) }));
}
export type WordBlock = ReturnType<typeof readWord>[number];

/** The document as the assistant reads it: every block with its number. */
export function wordText(bytes: Uint8Array, from = 1, to = Infinity) {
  const blocks = readWord(bytes);
  const { header, footer } = headerAndFooter(open(bytes));
  const shown = blocks.filter(({ number }) => number >= from && number <= to);
  return [
    ...header && from === 1 ? [`Header: ${header}`] : [], ...footer && from === 1 ? [`Footer: ${footer}`] : [],
    ...shown.map(({ number, style, text }) => `${number}${style ? ` (${style})` : ""}: ${text}`),
    ...shown.length < blocks.length ? [`This is ${shown[0]?.number ?? 0} to ${shown.at(-1)?.number ?? 0} of ${blocks.length} blocks.`] : [],
  ].join("\n");
}

/** Without the numbers, for search and for whoever only wants the words. */
export const wordMarkdown = (bytes: Uint8Array) => readWord(bytes).map(({ text }) => text.trim()).filter(Boolean).join("\n\n");

function headerAndFooter(file: OfficeFile) {
  const words = (type: string) => file.links(file.main).filter(link => link.type === type && link.path && file.has(link.path)).map(link => all(file.xml(link.path!), "w:p").map(plain).join(" ").trim()).find(Boolean);
  return { header: words("header"), footer: words("footer") };
}

function open(bytes: Uint8Array) {
  const file = new OfficeFile(bytes);
  if (!file.has(file.main) || !kid(file.root(file.main), "w:body")) throw new Unreadable("This is not a Word document, or it is in the strict format. Save it again as an ordinary .docx.");
  return file;
}
const body = (file: OfficeFile) => kid(file.root(file.main), "w:body")!;
/** The paragraphs and tables, also those in a box that Word puts around them, such as a table of contents. */
function blocksOf(file: OfficeFile) {
  const found: Element[] = [];
  const look = (of: Element) => {
    for (const each of kids(of)) {
      if (isNamed(each, "w:p") || isNamed(each, "w:tbl")) found.push(each);
      else if (isNamed(each, "w:sdt")) { const inside = kid(each, "w:sdtContent"); if (inside) look(inside); }
      else if (isNamed(each, "w:ins") || isNamed(each, "w:customXml")) look(each);
    }
  };
  const within = kid(file.root(file.main), "w:body");
  if (!within) throw new Unreadable("This is not a Word document, or it is in the strict format. Save it again as an ordinary .docx.");
  look(within);
  return found;
}

type Styles = Map<string, { name: string; numbered?: Element }>;
function namesOfStyles(file: OfficeFile): Styles {
  const path = file.linkedAs(file.main, "styles");
  if (!path) return new Map();
  return new Map(kids(file.root(path), "w:style").map(each => [attribute(each, "w:styleId") ?? "", { name: attribute(kid(each, "w:name"), "w:val") ?? "", numbered: kid(each, "w:pPr", "w:numPr") }]));
}
const styleOf = (styles: Styles, paragraph: Element) => styles.get(attribute(kid(paragraph, "w:pPr", "w:pStyle"), "w:val") ?? "");

function describe(file: OfficeFile, styles: Styles, block: Element): { kind: "paragraph" | "table"; style?: string; text: string } {
  if (isNamed(block, "w:tbl")) {
    const rows = kids(block, "w:tr").map(row => kids(row, "w:tc").map(cell => all(cell, "w:p").map(each => inline(file, each)).join("<br>").replace(/\|/gu, "\\|").replace(/\n/gu, "<br>")));
    const widest = Math.max(0, ...rows.map(row => row.length));
    const second = kids(kids(block, "w:tr").at(1) ?? block, "w:tc").map(cell => ({ right: " ---: |", end: " ---: |", center: " :---: |" })[attribute(kid(kid(cell, "w:p"), "w:pPr", "w:jc"), "w:val") ?? ""] ?? " --- |");
    const [head = [], ...rest] = rows;
    return { kind: "table", style: `table, ${rows.length} rows`, text: ["", `| ${head.join(" | ")} |`, `|${Array.from({ length: widest }, (_, at) => second[at] ?? " --- |").join("")}`, ...rest.map(row => `| ${row.join(" | ")} |`)].join("\n") };
  }
  const style = styleOf(styles, block);
  const words = inline(file, block);
  const heading = /^heading (\d)$/iu.exec(style?.name ?? "")?.[1];
  if (heading) return { kind: "paragraph", text: `${"#".repeat(Number(heading))} ${words}` };
  const list = kid(block, "w:pPr", "w:numPr") ?? style?.numbered;
  if (list && attribute(kid(list, "w:numId"), "w:val") !== "0") {
    const level = Number(attribute(kid(list, "w:ilvl"), "w:val") ?? 0);
    return { kind: "paragraph", text: `${"  ".repeat(level)}${formatOfList(file, list, level) === "bullet" ? "-" : "1."} ${words}` };
  }
  const plainStyle = !style || /^(?:normal|body text|list paragraph)$/iu.test(style.name);
  return { kind: "paragraph", ...!plainStyle && { style: style.name }, text: words };
}

function formatOfList(file: OfficeFile, list: Element, level: number) {
  const path = file.linkedAs(file.main, "numbering");
  if (!path) return "bullet";
  const root = file.root(path), id = attribute(kid(list, "w:numId"), "w:val");
  const abstract = attribute(kid(kids(root, "w:num").find(each => attribute(each, "w:numId") === id), "w:abstractNumId"), "w:val");
  const levels = kids(root, "w:abstractNum").find(each => attribute(each, "w:abstractNumId") === abstract);
  return attribute(kid(levels && kids(levels, "w:lvl").find(each => attribute(each, "w:ilvl") === String(level)), "w:numFmt"), "w:val") ?? "bullet";
}

const isOn = (of: Element | undefined) => of !== undefined && !/^(?:0|false|none)$/u.test(attribute(of, "w:val") ?? "1");

/** The words of a paragraph, with bold, italics and links as Markdown. What somebody deleted while changes were tracked is left out. */
function inline(file: OfficeFile, paragraph: Element): string {
  type Piece = { text: string; bold: boolean; italic: boolean; strike: boolean; link?: string };
  const pieces: Piece[] = [];
  const look = (of: Element, link?: string) => {
    for (const each of kids(of)) {
      if (isNamed(each, "w:r")) {
        const properties = kid(each, "w:rPr");
        const text = wordsOf(each);
        if (text) pieces.push({ text, bold: isOn(kid(properties, "w:b")), italic: isOn(kid(properties, "w:i")), strike: isOn(kid(properties, "w:strike")), link });
      } else if (isNamed(each, "w:hyperlink")) {
        const id = attribute(each, "r:id");
        look(each, id ? file.links(file.main).find(link => link.id === id)?.target : undefined);
      } else if (!isNamed(each, "w:pPr") && !isNamed(each, "w:del") && !isNamed(each, "w:moveFrom")) look(each, link);
    }
  };
  look(paragraph);
  const same = (a: Piece, b: Piece) => a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.link === b.link;
  const joined: Piece[] = [];
  for (const each of pieces) { const last = joined.at(-1); if (last && same(last, each)) last.text += each.text; else joined.push({ ...each }); }
  return joined.map(({ text, bold, italic, strike, link }) => {
    const [, before = "", words = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(text)!;
    if (!words) return text;
    const marks = `${strike ? "~~" : ""}${bold ? "**" : ""}${italic ? "*" : ""}`;
    const marked = `${marks}${words}${[...marks].reverse().join("")}`;
    return `${before}${link ? `[${marked}](${link})` : marked}${after}`;
  }).join("");
}

function wordsOf(run: Element) {
  let text = "";
  for (const each of kids(run)) {
    if (isNamed(each, "w:t")) text += each.textContent ?? "";
    else if (isNamed(each, "w:tab")) text += "\t";
    else if (isNamed(each, "w:br")) text += attribute(each, "w:type") === "page" ? "[page break]" : "\n";
    else if (isNamed(each, "w:drawing") || isNamed(each, "w:pict")) text += all(each, "c:chart").length ? "[chart]" : "[picture]";
    else if (isNamed(each, "w:footnoteReference")) text += "[note]";
  }
  return text;
}
const plain = (paragraph: Element) => all(paragraph, "w:r").map(wordsOf).join("");

// Changing.

export function changeWord(bytes: Uint8Array, changes: WordChange[], findPicture?: FindPicture): Uint8Array {
  const file = open(bytes);
  // Every number means the block that had it when the document was read, also after other changes in the same call.
  const blocks = blocksOf(file);
  const block = (number: number) => {
    const found = blocks[number - 1];
    if (!found?.parentNode) throw new Unreadable(`There is no block ${number}. ${blocks.length ? `They go from 1 to ${blocks.length}.` : "The document is empty."}`);
    return found;
  };
  const range = (from: number, to = from) => Array.from({ length: Math.max(1, to - from + 1) }, (_, at) => block(from + at));
  file.edit(file.main);
  for (const change of changes) {
    if ("replace" in change) {
      const places = change.block === undefined ? [...blocks, ...furniture(file)].filter(each => each.parentNode) : [block(change.block)];
      let count = 0;
      for (const each of places.flatMap(paragraphsIn)) { count += replaceIn(each, change.replace, change.with, change.all ?? change.block === undefined); if (count && !(change.all ?? change.block === undefined)) break; }
      if (!count) throw new Unreadable(`"${change.replace}" is not in ${change.block === undefined ? "the document" : `block ${change.block}`}. Give the words exactly, without the marks of Markdown.`);
    } else if ("page" in change) setPage(file, change.page);
    else if ("table" in change) changeTable(file, block(change.table), change);
    else if ("format" in change) for (const each of range(change.block, change.to).flatMap(paragraphsIn)) format(file, each, change.format);
    else if ("delete" in change) range(change.delete, change.to).forEach(remove);
    else if ("block" in change) {
      const old = range(change.block, change.to);
      const made = blocksFrom(file, change.markdown, old[0]);
      const [only] = made;
      const same = made.length === 1 && old.length === 1 && isNamed(only!, "w:p") && isNamed(old[0]!, "w:p") && !kid(only!, "w:pPr");
      // New words for one paragraph look like the ones before.
      if (same) rewrite(old[0]!, only!);
      else { for (const each of made) insert(old[0]!.parentNode!, each, old[0]); old.forEach(remove); }
    } else {
      const made = change.picture !== undefined ? [pictureParagraph(file, pictureFrom(findPicture, change.picture), change.width)] : change.chart ? [chartParagraph(file, change.chart, change.width)] : blocksFrom(file, change.markdown ?? "", change.after ? block(change.after) : undefined);
      if (change.after === 0) for (const each of made.reverse()) body(file).insertBefore(each, body(file).firstChild);
      else {
        const after = block(change.after);
        for (const each of made.reverse()) insert(after.parentNode!, each, after.nextSibling);
      }
    }
  }
  // A table brings an empty paragraph after it. In the middle of a document something else can keep the distance already.
  const styles = namesOfStyles(file);
  kids(body(file)).forEach((gap, at, every) => { const next = every[at + 1]; if (gaps.has(gap) && next && isNamed(next, "w:p") && (!all(next, "w:r").length || /^heading \d$/iu.test(styleOf(styles, next)?.name ?? ""))) drop(gap); });
  // Word wants a paragraph after a last table.
  const last = kids(body(file)).filter(each => !isNamed(each, "w:sectPr")).at(-1);
  if (!last || isNamed(last, "w:tbl")) body(file).insertBefore(make(file.xml(file.main), "w:p"), kid(body(file), "w:sectPr") ?? null);
  return file.save();
}

const pictureFrom = (find: FindPicture | undefined, name: string) => { if (!find) throw new Unreadable("There is no picture to put in."); return find(name); };
/** The empty paragraphs that came with a table in this change. */
const gaps = new WeakSet<Element>();
const paragraphsIn = (block: Element) => isNamed(block, "w:p") ? [block] : all(block, "w:p");
const furniture = (file: OfficeFile) => file.links(file.main).filter(({ type, path }) => /^(?:header|footer)$/u.test(type) && path && file.has(path)).flatMap(({ path }) => all(file.edit(path!), "w:p"));

function remove(block: Element) {
  // The settings of a part of the document stand in its last paragraph.
  const section = kid(block, "w:pPr", "w:sectPr");
  if (section) for (const each of kids(block)) { if (!isNamed(each, "w:pPr")) block.removeChild(each); } else drop(block);
}

/** Finds words, also where Word cut them into pieces, and puts others there. They look like the first of the old ones. */
function replaceIn(paragraph: Element, old: string, next: string, every: boolean) {
  let count = 0, from = 0;
  for (;;) {
    const texts = all(paragraph, "w:t").filter(each => !inDeleted(each));
    const whole = texts.map(each => each.textContent ?? "").join("");
    const at = old ? whole.indexOf(old, from) : -1;
    if (at < 0) return count;
    let start = 0, put = false;
    for (const each of texts) {
      const text = each.textContent ?? "", end = start + text.length;
      if (end > at && start < at + old.length) {
        writeText(each, text.slice(0, Math.max(0, at - start)) + (put ? "" : next) + text.slice(Math.max(0, at + old.length - start)));
        put = true;
      }
      start = end;
    }
    count++;
    from = at + next.length;
    if (!every) return count;
  }
}
const inDeleted = (of: Element) => { for (let at = of.parentNode as Element | null; at; at = at.parentNode as Element | null) if (at.localName === "del" || at.localName === "moveFrom") return true; return false; };

function writeText(of: Element, text: string) {
  while (of.firstChild) of.removeChild(of.firstChild);
  of.appendChild(of.ownerDocument!.createTextNode(text));
  setAll(of, { "xml:space": "preserve" });
}

/** Gives a paragraph the runs of a new one. Bold and italics are the new ones', the rest is what the first old run had. */
function rewrite(old: Element, next: Element) {
  const first = kid(all(old, "w:r").find(each => wordsOf(each).trim()), "w:rPr");
  for (const each of kids(old)) if (!isNamed(each, "w:pPr")) old.removeChild(each);
  for (const each of kids(next)) {
    for (const run of isNamed(each, "w:r") ? [each] : all(each, "w:r")) {
      const own = kid(run, "w:rPr");
      if (!first) continue;
      const properties = first.cloneNode(true) as Element;
      for (const name of ["w:b", "w:bCs", "w:i", "w:iCs", "w:strike"]) drop(kid(properties, name));
      if (own) for (const part of kids(own)) putIn(properties, part, runOrder);
      drop(own);
      insert(run, properties, run.firstChild);
    }
    old.appendChild(each);
  }
}

function format(file: OfficeFile, paragraph: Element, { style, bold, italic, underline, strike, color, highlight, size, font, align, list, spaceBefore, spaceAfter, lineSpacing, indent, newPage }: BlockFormat) {
  const properties = kid(paragraph, "w:pPr") ?? insert(paragraph, make(paragraph, "w:pPr"), paragraph.firstChild);
  const put = (name: string, attributes?: Record<string, string | number>) => putIn(properties, make(paragraph, name, attributes), paragraphOrder);
  if (style !== undefined) put("w:pStyle", { "w:val": styleNamed(file, style) });
  if (align) put("w:jc", { "w:val": align === "justify" ? "both" : align });
  if (list) {
    if (list === "none") add(put("w:numPr"), "w:numId", { "w:val": 0 });
    else { const holds = put("w:numPr"); add(holds, "w:ilvl", { "w:val": 0 }); add(holds, "w:numId", { "w:val": listFor(file, list, list === "numbers" ? idBefore(paragraph) : undefined) }); }
  }
  if (spaceBefore !== undefined || spaceAfter !== undefined || lineSpacing !== undefined) {
    const spacing = kid(properties, "w:spacing") ?? put("w:spacing");
    setAll(spacing, { ...spaceBefore !== undefined && { "w:before": Math.round(spaceBefore * 20) }, ...spaceAfter !== undefined && { "w:after": Math.round(spaceAfter * 20) }, ...lineSpacing !== undefined && { "w:line": Math.round(lineSpacing * 240), "w:lineRule": "auto" } });
  }
  if (indent !== undefined) put("w:ind", { "w:left": Math.round(indent * cm) });
  if (newPage !== undefined) put("w:pageBreakBefore", newPage ? {} : { "w:val": "0" });
  const runs = all(paragraph, "w:r");
  for (const run of runs) formatRun(run, { bold, italic, underline, strike, color, highlight, size, font });
}

export function formatRun(run: Element, { bold, italic, underline, strike, color, highlight, size, font }: Pick<BlockFormat, "bold" | "italic" | "underline" | "strike" | "color" | "highlight" | "size" | "font">) {
  const wanted: [string, Record<string, string | number> | undefined][] = [];
  const flag = (name: string, on: boolean | undefined) => { if (on !== undefined) wanted.push([name, on ? {} : { "w:val": "0" }]); };
  flag("w:b", bold); flag("w:i", italic); flag("w:strike", strike);
  if (underline !== undefined) wanted.push(["w:u", { "w:val": underline ? "single" : "none" }]);
  if (color !== undefined) wanted.push(["w:color", { "w:val": hex(color) }]);
  if (highlight !== undefined) wanted.push(["w:shd", { "w:val": "clear", "w:color": "auto", "w:fill": hex(highlight) }]);
  if (size !== undefined) wanted.push(["w:sz", { "w:val": Math.round(size * 2) }], ["w:szCs", { "w:val": Math.round(size * 2) }]);
  if (font !== undefined) wanted.push(["w:rFonts", { "w:ascii": font, "w:hAnsi": font, "w:cs": font, "w:eastAsia": font }]);
  if (!wanted.length) return;
  const properties = kid(run, "w:rPr") ?? insert(run, make(run, "w:rPr"), run.firstChild);
  for (const [name, attributes] of wanted) putIn(properties, make(run, name, attributes), runOrder);
}

/** The list of the paragraph above, so a new number goes on from it. */
function idBefore(paragraph: Element) {
  let before = paragraph.previousSibling;
  while (before && before.nodeType !== 1) before = before.previousSibling;
  return before ? attribute(kid(before as Element, "w:pPr", "w:numPr", "w:numId"), "w:val") : undefined;
}

/** The id of a style by the name that people see. A usual one that this document doesn't have is added. */
function styleNamed(file: OfficeFile, name: string): string {
  const path = file.linkedAs(file.main, "styles") ?? addStyles(file);
  const find = (root: Element) => kids(root, "w:style").find(each => attribute(kid(each, "w:name"), "w:val")?.toLowerCase() === name.trim().toLowerCase());
  const known = find(file.root(path));
  if (known) return attribute(known, "w:styleId")!;
  const ours = find(parse(wordStyles()).documentElement!);
  if (!ours) {
    const names = kids(file.root(path), "w:style").filter(each => attribute(each, "w:type") === "paragraph").map(each => attribute(kid(each, "w:name"), "w:val"));
    throw new Unreadable(`There is no style "${name}". This document has: ${names.join(", ")}.`);
  }
  const root = file.edit(path);
  root.appendChild(root.ownerDocument!.importNode(ours, true));
  const based = attribute(kid(ours, "w:basedOn"), "w:val");
  if (based && !kids(root, "w:style").some(each => attribute(each, "w:styleId") === based)) setAll(kid(ours, "w:basedOn")!, { "w:val": "Normal" });
  return attribute(ours, "w:styleId")!;
}
function addStyles(file: OfficeFile) {
  file.addPart("word/styles.xml", wordStyles(), "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml");
  file.link(file.main, "styles", "word/styles.xml");
  return "word/styles.xml";
}

const listOf = { bullets: "50424c01", numbers: "50424c02" } as const;
/** A list in this document. Numbers begin at 1 in each new one. */
function listFor(file: OfficeFile, kind: "bullets" | "numbers", goesOn?: string) {
  if (goesOn && goesOn !== "0") return goesOn;
  let path = file.linkedAs(file.main, "numbering");
  if (!path) {
    path = "word/numbering.xml";
    file.addPart(path, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`, "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml");
    file.link(file.main, "numbering", path);
  }
  const root = file.edit(path);
  const next = (name: string, id: string) => Math.max(0, ...kids(root, name).map(each => Number(attribute(each, id)) || 0)) + 1;
  let abstract = kids(root, "w:abstractNum").find(each => attribute(kid(each, "w:nsid"), "w:val")?.toLowerCase() === listOf[kind]);
  if (!abstract) {
    abstract = make(root, "w:abstractNum", { "w:abstractNumId": next("w:abstractNum", "w:abstractNumId") }, make(root, "w:nsid", { "w:val": listOf[kind] }), make(root, "w:multiLevelType", { "w:val": "hybridMultilevel" }),
      ...Array.from({ length: 9 }, (_, level) => make(root, "w:lvl", { "w:ilvl": level }, make(root, "w:start", { "w:val": 1 }),
        make(root, "w:numFmt", { "w:val": kind === "bullets" ? "bullet" : ["decimal", "lowerLetter", "lowerRoman"][level % 3] }),
        make(root, "w:lvlText", { "w:val": kind === "bullets" ? ["•", "–", "•"][level % 3] : `%${level + 1}.` }), make(root, "w:lvlJc", { "w:val": "left" }),
        make(root, "w:pPr", {}, make(root, "w:ind", { "w:left": 425 * (level + 1), "w:hanging": 425 })))));
    insert(root, abstract, kids(root, "w:num")[0] ?? kid(root, "w:numIdMacAtCleanup"));
  }
  const of = attribute(abstract, "w:abstractNumId")!;
  if (kind === "bullets") {
    const known = kids(root, "w:num").find(each => attribute(kid(each, "w:abstractNumId"), "w:val") === of);
    if (known) return attribute(known, "w:numId")!;
  }
  const id = next("w:num", "w:numId");
  insert(root, make(root, "w:num", { "w:numId": id }, make(root, "w:abstractNumId", { "w:val": of }),
    kind === "numbers" && make(root, "w:lvlOverride", { "w:ilvl": 0 }, make(root, "w:startOverride", { "w:val": 1 }))), kid(root, "w:numIdMacAtCleanup") ?? null);
  return String(id);
}

/** Paragraphs and tables from Markdown, in the styles of this document. */
function blocksFrom(file: OfficeFile, markdown: string, beside?: Element): Element[] {
  const near = file.xml(file.main);
  // A new point in a list looks like the one that it stands beside.
  const listed = beside && isNamed(beside, "w:p") && /^\s*(?:(-)|1\.) /u.exec(describe(file, namesOfStyles(file), beside).text);
  const paragraph = (tokens: Token[], style?: string, more: Element[] = []) => {
    const properties = style || more.length ? [make(near, "w:pPr", {}, ...style ? [make(near, "w:pStyle", { "w:val": style })] : [], ...more)] : [];
    return make(near, "w:p", {}, ...properties, ...runs(tokens));
  };
  type Look = { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean; link?: boolean };
  const run = (text: string, { bold, italic, strike, code, link }: Look, extra?: Element) => {
    const properties = [
      ...link ? [make(near, "w:rStyle", { "w:val": styleNamed(file, "Hyperlink") })] : [], ...code ? [make(near, "w:rFonts", { "w:ascii": "Courier New", "w:hAnsi": "Courier New", "w:cs": "Courier New" })] : [],
      ...bold ? [make(near, "w:b")] : [], ...italic ? [make(near, "w:i")] : [], ...strike ? [make(near, "w:strike")] : [],
    ];
    const pieces = text.split(/(\t|\n)/u).filter(Boolean).map(each => each === "\t" ? make(near, "w:tab") : each === "\n" ? make(near, "w:br") : make(near, "w:t", { "xml:space": "preserve" }, each));
    return make(near, "w:r", {}, properties.length > 0 && make(near, "w:rPr", {}, ...properties), ...pieces, extra);
  };
  const runs = (tokens: Token[], look: Look = {}): Element[] => tokens.flatMap(token => {
    switch (token.type) {
      case "strong": return runs(token.tokens!, { ...look, bold: true });
      case "em": return runs(token.tokens!, { ...look, italic: true });
      case "del": return runs(token.tokens!, { ...look, strike: true });
      case "codespan": return [run(unescaped((token as Tokens.Codespan).text), { ...look, code: true })];
      case "br": return [run("\n", look)];
      case "link": {
        const { href, tokens = [] } = token as Tokens.Link;
        if (!/^(?:https?:|mailto:|tel:)/iu.test(href)) return runs(tokens, look);
        return [make(near, "w:hyperlink", { "r:id": file.link(file.main, "hyperlink", href, { web: true }) }, ...runs(tokens, { ...look, link: true }))];
      }
      case "html": return /^<br\s*\/?>$/iu.test(token.raw.trim()) ? [run("\n", look)] : [];
      default: return "tokens" in token && token.tokens?.length ? runs(token.tokens, look) : [run(unescaped((token as Tokens.Text).text ?? token.raw), look)];
    }
  });
  const list = ({ items, ordered }: Tokens.List, level: number, id: string): Element[] => items.flatMap(item => {
    const made: Element[] = [];
    const numbering = () => make(near, "w:numPr", {}, make(near, "w:ilvl", { "w:val": Math.min(level, 8) }), make(near, "w:numId", { "w:val": id }));
    for (const token of item.tokens) {
      if (token.type === "list") made.push(...list(token as Tokens.List, level + 1, (token as Tokens.List).ordered === ordered ? id : listFor(file, (token as Tokens.List).ordered ? "numbers" : "bullets")));
      else if (listed && level === 0 && !made.length && ordered === !listed[1] && token.type === "text") {
        const like = make(near, "w:p", {}, ...runs(token.tokens ?? [token]));
        insert(like, kid(beside!, "w:pPr")!.cloneNode(true), like.firstChild);
        made.push(like);
      } else if (token.type === "text" || token.type === "paragraph") made.push(paragraph([...item.task && !made.length ? [{ type: "text", raw: "", text: item.checked ? "☒ " : "☐ " } as Token] : [], ...token.tokens ?? [token]], styleNamed(file, "List Paragraph"), made.length ? [make(near, "w:ind", { "w:left": 425 * (level + 1) })] : [numbering()]));
      else if (token.type !== "space") made.push(...blocks([token]));
    }
    return made;
  });
  const gap = () => { const made = make(near, "w:p", {}, make(near, "w:pPr", {}, make(near, "w:spacing", { "w:before": 0, "w:after": 0 }))); gaps.add(made); return made; };
  const blocks = (tokens: Token[]): Element[] => tokens.flatMap((token, at): Element[] => {
    switch (token.type) {
      case "heading": return [paragraph(token.tokens!, styleNamed(file, `heading ${Math.min((token as Tokens.Heading).depth, 4)}`))];
      case "paragraph": case "text": return /^(?:\\pagebreak|\\newpage|\[page break\])$/u.test(token.raw.trim()) ? [make(near, "w:p", {}, make(near, "w:r", {}, make(near, "w:br", { "w:type": "page" })))] : [paragraph(token.tokens ?? [token])];
      case "list": return list(token as Tokens.List, 0, listFor(file, (token as Tokens.List).ordered ? "numbers" : "bullets"));
      case "blockquote": return (token as Tokens.Blockquote).tokens.flatMap(each => "tokens" in each && each.tokens ? [paragraph(each.tokens, styleNamed(file, "Quote"))] : []);
      case "code": return (token as Tokens.Code).text.split("\n").map(line => paragraph([{ type: "codespan", raw: line, text: escaped(line) } as Token], styleNamed(file, "No Spacing")));
      case "hr": return [make(near, "w:p", {}, make(near, "w:pPr", {}, make(near, "w:pBdr", {}, make(near, "w:bottom", { "w:val": "single", "w:sz": 4, "w:space": 1, "w:color": "D4D4D8" }))))];
      // Two tables need a paragraph between them, and so does the end. A heading has its own space above it.
      case "table": return [table(token as Tokens.Table), ...tokens.slice(at + 1).find(({ type }) => type !== "space")?.type === "heading" ? [] : [gap()]];
      default: return [];
    }
  });
  const table = ({ header, rows, align }: Tokens.Table) => {
    const width = widthOfText(file), each = Math.floor(width / header.length);
    // A new table looks like the others in the document.
    const known = blocksOf(file).find(each => isNamed(each, "w:tbl") && kid(each, "w:tblPr", "w:tblStyle"));
    const style = known ? attribute(kid(known, "w:tblPr", "w:tblStyle"), "w:val")! : styleNamed(file, "Simple Table");
    const row = (cells: Tokens.TableCell[], head: boolean) => make(near, "w:tr", {}, head && make(near, "w:trPr", {}, make(near, "w:cantSplit"), make(near, "w:tblHeader")),
      ...cells.map((cell, at) => make(near, "w:tc", {}, make(near, "w:tcPr", {}, make(near, "w:tcW", { "w:w": each, "w:type": "dxa" })), paragraph(cell.tokens, undefined, align[at] && align[at] !== "left" ? [make(near, "w:jc", { "w:val": align[at]! })] : []))));
    return make(near, "w:tbl", {},
      make(near, "w:tblPr", {}, make(near, "w:tblStyle", { "w:val": style }), make(near, "w:tblW", { "w:w": width, "w:type": "dxa" }), make(near, "w:tblLook", { "w:val": "0420", "w:firstRow": 1, "w:lastRow": 0, "w:firstColumn": 0, "w:lastColumn": 0, "w:noHBand": 0, "w:noVBand": 1 })),
      make(near, "w:tblGrid", {}, ...header.map(() => make(near, "w:gridCol", { "w:w": each }))), row(header, true), ...rows.map(cells => row(cells, false)));
  };
  return blocks(marked.lexer(markdown));
}
const unescaped = (text: string) => text.replace(/&(lt|gt|quot|#39|amp);/gu, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]!);

const lastSection = (file: OfficeFile) => kid(body(file), "w:sectPr") ?? body(file).appendChild(make(file.xml(file.main), "w:sectPr"));
function widthOfText(file: OfficeFile) {
  const section = kid(body(file), "w:sectPr"), size = kid(section, "w:pgSz"), margins = kid(section, "w:pgMar");
  return Math.max(2000, Number(attribute(size, "w:w") ?? 11906) - Number(attribute(margins, "w:left") ?? 1440) - Number(attribute(margins, "w:right") ?? 1440));
}

const papers = { A4: [11906, 16838], Letter: [12240, 15840], A3: [16838, 23811], A5: [8391, 11906], Legal: [12240, 20160] } as const;

function setPage(file: OfficeFile, { size, landscape, margins, header, footer, pageNumbers }: PageSetup) {
  const root = file.edit(file.main);
  lastSection(file);
  const before = widthOfText(file);
  for (const section of all(root, "w:sectPr")) {
    const near = section;
    if (size || landscape !== undefined) {
      const before = kid(section, "w:pgSz");
      const now = [Number(attribute(before, "w:w") ?? papers.A4[0]), Number(attribute(before, "w:h") ?? papers.A4[1])];
      const [short, long] = size ? papers[size] : [Math.min(...now), Math.max(...now)];
      const lies = landscape ?? now[0]! > now[1]!;
      putIn(section, make(near, "w:pgSz", lies ? { "w:w": long, "w:h": short, "w:orient": "landscape" } : { "w:w": short, "w:h": long }), sectionOrder);
    }
    if (margins !== undefined) {
      const wide = Math.round(margins * cm);
      putIn(section, make(near, "w:pgMar", { "w:top": wide, "w:right": wide, "w:bottom": wide, "w:left": wide, "w:header": Math.min(708, wide), "w:footer": Math.min(708, wide), "w:gutter": 0 }), sectionOrder);
    }
  }
  // A table that went from one margin to the other still does.
  const now = widthOfText(file);
  if (now !== before) for (const table of kids(body(file), "w:tbl")) {
    const width = kid(table, "w:tblPr", "w:tblW");
    if (attribute(width, "w:type") !== "dxa" || Math.abs(Number(attribute(width, "w:w")) - before) > 20) continue;
    for (const each of [width!, ...all(table, "w:gridCol"), ...all(table, "w:tcW")]) if ((attribute(each, "w:type") ?? "dxa") === "dxa") each.setAttribute("w:w", String(Math.floor(Number(attribute(each, "w:w")) * now / before)));
  }
  if (header !== undefined) setFurniture(file, "header", header, false);
  if (footer !== undefined || pageNumbers !== undefined) setFurniture(file, "footer", footer ?? headerAndFooter(file).footer?.replace(/\s*\d+$/u, "") ?? "", pageNumbers ?? false);
}

/** The line above or under every page. */
function setFurniture(file: OfficeFile, kind: "header" | "footer", text: string, numbers: boolean) {
  const path = file.free(`word/${kind}`, "xml"), name = kind === "header" ? "hdr" : "ftr";
  const line = (inside: string) => `<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:pPr><w:tabs><w:tab w:val="right" w:pos="${widthOfText(file)}"/></w:tabs></w:pPr>${inside}</w:p>`;
  const run = (inside: string) => `<w:r><w:rPr><w:color w:val="6B6B74"/><w:sz w:val="18"/></w:rPr>${inside}</w:r>`;
  file.addPart(path, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${name} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${line(
    `${text ? run(`<w:t xml:space="preserve">${escaped(text)}</w:t>`) : ""}${numbers ? `${run("<w:tab/>")}<w:fldSimple w:instr=" PAGE ">${run("<w:t>1</w:t>")}</w:fldSimple>` : ""}`)}</w:${name}>`, `application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`);
  const id = file.link(file.main, kind, path);
  for (const section of all(file.edit(file.main), "w:sectPr")) {
    for (const each of kids(section, `w:${kind}Reference`)) if ((attribute(each, "w:type") ?? "default") === "default") section.removeChild(each);
    insert(section, make(section, `w:${kind}Reference`, { "w:type": "default", "r:id": id }), section.firstChild);
  }
}

function changeTable(file: OfficeFile, table: Element, { row, column, text, format: look, addRow, addColumn, deleteRow, deleteColumn }: Extract<WordChange, { table: number }>) {
  if (!isNamed(table, "w:tbl")) throw new Unreadable("That block is not a table.");
  const rows = () => kids(table, "w:tr");
  const need = <Found>(found: Found | undefined, what: string) => { if (!found) throw new Unreadable(`The table has no ${what}.`); return found; };
  const fill = (cell: Element, words: string) => {
    const [first, ...others] = kids(cell, "w:p");
    others.forEach(drop);
    const made = blocksFrom(file, words)[0] ?? make(table, "w:p");
    if (first) rewrite(first, made); else cell.appendChild(made);
  };
  const like = (cell: Element, words: string) => { const next = cell.cloneNode(true) as Element; fill(next, words); return next; };
  if (text !== undefined) fill(need(kids(need(rows()[(row ?? 1) - 1], `row ${row ?? 1}`), "w:tc")[(column ?? 1) - 1], `column ${column ?? 1}`), text);
  // Without a row it is the whole column, without a column the whole row.
  if (look) for (const cells of (row ? [need(rows()[row - 1], `row ${row}`)] : rows()).map(each => kids(each, "w:tc"))) for (const cell of column ? [need(cells[column - 1], `column ${column}`)] : cells) for (const each of paragraphsIn(cell)) format(file, each, look);
  if (addRow) {
    const before = need(rows()[(row ?? rows().length) - 1], `row ${row}`);
    const next = before.cloneNode(true) as Element;
    // Under a head, the new row looks like the ones in the middle.
    const look = rows().length > 1 && before === rows()[0] ? rows()[1]!.cloneNode(true) as Element : next;
    drop(kid(look, "w:trPr", "w:tblHeader"));
    kids(look, "w:tc").forEach((cell, at) => fill(cell, addRow[at] ?? ""));
    insert(table, look, before.nextSibling);
  }
  if (addColumn) {
    const at = (column ?? kids(rows()[0]!, "w:tc").length) - 1;
    rows().forEach((each, number) => { const before = need(kids(each, "w:tc")[at], `column ${at + 1}`); insert(each, like(before, addColumn[number] ?? ""), before.nextSibling); });
    fitColumns(file, table);
  }
  if (deleteRow) drop(need(rows()[deleteRow - 1], `row ${deleteRow}`));
  if (deleteColumn) { for (const each of rows()) drop(need(kids(each, "w:tc")[deleteColumn - 1], `column ${deleteColumn}`)); fitColumns(file, table); }
}

function fitColumns(file: OfficeFile, table: Element) {
  const count = Math.max(...kids(table, "w:tr").map(row => kids(row, "w:tc").length)), each = Math.floor(widthOfText(file) / count);
  const grid = kid(table, "w:tblGrid");
  if (grid) { kids(grid).forEach(drop); for (let at = 0; at < count; at++) add(grid, "w:gridCol", { "w:w": each }); }
  for (const cell of all(table, "w:tcW")) setAll(cell, { "w:w": each, "w:type": "dxa" });
}

/** The id of a new drawing. Two with the same one make Word say that the file is damaged. */
const drawingId = (file: OfficeFile) => Math.max(0, ...all(file.xml(file.main), "wp:docPr").map(each => Number(each.getAttribute("id")) || 0)) + 1;

function drawing(file: OfficeFile, width: number, height: number, name: string, inside: string) {
  const id = drawingId(file);
  const made = parse(`<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${width}" cy="${height}"/><wp:docPr id="${id}" name="${name} ${id}"/><a:graphic>${inside.replaceAll("{id}", String(id))}</a:graphic></wp:inline></w:drawing></w:r></w:p>`);
  return file.xml(file.main).importNode(made.documentElement!, true);
}

function pictureParagraph(file: OfficeFile, picture: Picture, wanted?: number) {
  const size = sizeOfPicture(picture.data);
  const most = widthOfText(file) / cm * emu;
  const width = Math.round(Math.min(most, wanted ? wanted * emu : size.width * 9525)), height = Math.round(width * size.height / size.width);
  const link = file.link(file.main, "image", file.addPicture("word/media", picture));
  return drawing(file, width, height, "Picture", `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="{id}" name="Picture {id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${link}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>`);
}

function chartParagraph(file: OfficeFile, chart: Chart, wanted?: number) {
  const width = Math.round(Math.min(widthOfText(file) / cm, wanted ?? 16) * emu);
  const link = file.link(file.main, "chart", chartPart(file, "word", chart));
  return drawing(file, width, Math.round(width * 0.55), "Chart", `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${link}"/></a:graphicData>`);
}

/** A new document from Markdown. */
export function makeWord({ markdown, page }: { markdown: string; page?: PageSetup }): Uint8Array {
  const file = new OfficeFile(blankWord());
  file.edit(file.main);
  const end = kid(body(file), "w:sectPr")!;
  for (const each of kids(body(file), "w:p")) drop(each);
  // `# ` at the very beginning is the title of the document.
  const [, title, rest] = /^\s*#\s+(.+)\n?([\s\S]*)$/u.exec(markdown) ?? [];
  const blocks = title && !/^#\s/mu.test(rest!) ? [...titled(file, title), ...blocksFrom(file, lifted(rest!))] : blocksFrom(file, markdown);
  for (const each of blocks.length ? blocks : [make(end, "w:p")]) body(file).insertBefore(each, end);
  if (blocks.at(-1)?.localName === "tbl") body(file).insertBefore(make(end, "w:p"), end);
  if (page) setPage(file, page);
  return file.save();
}
/** What follows in a document that `makeWord` began. `titled` when it began with a title. */
export function moreWord(bytes: Uint8Array, markdown: string, { titled = false } = {}): Uint8Array {
  const blocks = readWord(bytes), [table, last] = blocks.slice(-2), words = titled ? lifted(markdown) : markdown;
  // The empty paragraph after a table is only needed until a heading comes.
  return changeWord(bytes, [last && !last.text && table?.kind === "table" && /^\s*#/u.test(words) ? { block: blocks.length, markdown: words } : { after: blocks.length, markdown: words }]);
}
/** A new document from words without Markdown, line by line. */
export const plainWord = (text: string) => makeWord({ markdown: text.replace(/\r\n?/gu, "\n").split("\n").map(line => line.replace(/[\\`*_{}[\]()#+\-.!|<>~&=]/gu, "\\$&")).join("\n\n") });
function titled(file: OfficeFile, title: string) {
  const made = blocksFrom(file, title);
  for (const each of made) format(file, each, { style: "Title" });
  return made;
}
/** Under a title, `##` is the first heading. */
const lifted = (markdown: string) => {
  let code = false;
  return markdown.split("\n").map(line => { if (/^\s*```/u.test(line)) code = !code; return code ? line : line.replace(/^##(#*\s)/u, "#$1"); }).join("\n");
};
