import { marked, type Token, type Tokens } from "marked";
import { chartPart, sourceOfRows, type Chart } from "./chart.ts";
import { add, all, attribute, drop, escaped, hex, insert, isNamed, kid, kids, make, OfficeFile, parse, putIn, setAll, setText, type Element, type Picture } from "./package.ts";
import { sizeOfPicture } from "./picture.ts";
import { makeWorkbook } from "./sheet.ts";
import { blankSlide, blankSlides, notesMaster, notesOf, theme, type DeckLook } from "./slides-blank.ts";
import { Unreadable } from "./unreadable.ts";

// PowerPoint decks. A slide is a list of shapes, each with a number of its own that stays the same.

/** Hundredths of the slide, from its left and its top. */
export type Place = { x?: number; y?: number; width?: number; height?: number };
export type ShapeFormat = {
  bold?: boolean; italic?: boolean; underline?: boolean; size?: number; color?: string; font?: string; align?: "left" | "center" | "right"; vertical?: "top" | "middle" | "bottom";
  fill?: string; line?: string; lineWidth?: number; bullets?: boolean;
};
export type ShapeKind = "text" | "rectangle" | "rounded" | "ellipse" | "triangle" | "arrow" | "chevron" | "line";
/** What the assistant and the person's own buttons can do. Slides have the number that they had before the change. */
export type SlideChange =
  | { replace: string; with: string; slide?: number }
  | { addSlide: NewSlide; after?: number }
  | { slide: number } & (
    | { shape: number; text: string }
    | { shape: number; format: ShapeFormat }
    | { shape: number; move: Place & { turn?: number } }
    | { shape: number; order: "front" | "back" }
    | { shape: number; copy: true }
    | { shape: number; remove: true }
    | { shape: number; row: number; column: number; text: string }
    | { shape: number; addRow: string[]; row?: number }
    | { shape: number; deleteRow: number }
    | { add: ShapeKind; text?: string; format?: ShapeFormat } & Place
    | { picture: string } & Place
    | { table: string[][] } & Place
    | { chart: Chart } & Place
    | { notes: string }
    | { background: string }
    | { copySlide: true } | { removeSlide: true } | { moveTo: number }
  )
  | { theme: DeckLook };

const emuPerPoint = 12_700;
const textOrder = ["ln", "noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill", "effectLst", "effectDag", "highlight", "uLnTx", "uLn", "uFillTx", "uFill", "latin", "ea", "cs", "sym", "hlinkClick", "hlinkMouseOver", "rtl", "extLst"];
const shapeOrder = ["xfrm", "custGeom", "prstGeom", "noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill", "ln", "effectLst", "effectDag", "scene3d", "sp3d", "extLst"];
const paragraphOrder = ["lnSpc", "spcBef", "spcAft", "buClrTx", "buClr", "buSzTx", "buSzPct", "buSzPts", "buFontTx", "buFont", "buNone", "buAutoNum", "buChar", "buBlip", "tabLst", "defRPr", "extLst"];
const fills = ["a:noFill", "a:solidFill", "a:gradFill", "a:blipFill", "a:pattFill", "a:grpFill"];

export type Shape = { id: number; kind: "title" | "text" | "shape" | "picture" | "table" | "chart" | "line" | "group" | "other"; name: string; text: string; x: number; y: number; width: number; height: number; turn: number };
export type Slide = { number: number; layout: string; hidden: boolean; shapes: Shape[]; notes: string };

export class Deck {
  readonly file: OfficeFile;
  readonly main: string;
  constructor(bytes: Uint8Array) {
    this.file = new OfficeFile(bytes);
    this.main = this.file.main;
    if (!this.file.has(this.main) || !kid(this.file.root(this.main), "p:sldSz")) throw new Unreadable("This is not a PowerPoint deck, or it is in the strict format. Save it again as an ordinary .pptx.");
  }

  get size() { const size = kid(this.file.root(this.main), "p:sldSz")!; return { width: Number(size.getAttribute("cx")), height: Number(size.getAttribute("cy")) }; }
  get #list() { const list = kid(this.file.root(this.main), "p:sldIdLst"); return list ? kids(list, "p:sldId") : []; }
  /** Where the slides are in the file, in the order of the deck. */
  get paths() { return this.#list.map(each => this.file.linked(this.main, attribute(each, "r:id")!)!); }
  tree = (path: string) => kid(this.file.root(path), "p:cSld", "p:spTree")!;

  get layouts() {
    return this.file.links(this.main).filter(({ type }) => type === "slideMaster").flatMap(({ path: master }) => {
      const order = kid(this.file.root(master!), "p:sldLayoutIdLst");
      return (order ? kids(order) : []).map(each => this.file.linked(master!, attribute(each, "r:id")!)!).map(path => ({ path, name: kid(this.file.root(path), "p:cSld")!.getAttribute("name") ?? "" }));
    });
  }

  get slides(): Slide[] { return this.paths.map((path, at) => this.slide(path, at + 1)); }
  slide(path: string, number: number): Slide {
    const layout = this.file.linkedAs(path, "slideLayout");
    return {
      number, layout: layout ? kid(this.file.root(layout), "p:cSld")!.getAttribute("name") ?? "" : "", hidden: this.file.root(path).getAttribute("show") === "0",
      shapes: shapesIn(this.tree(path)).map(each => this.describe(path, each)), notes: this.notes(path),
    };
  }

  describe(path: string, element: Element): Shape {
    const { width: across, height: down } = this.size, name = nameOf(element)!, place = this.place(path, element);
    const holds = holderOf(element)?.getAttribute("type");
    const part = (value: number, of: number) => Math.round(value / of * 1000) / 10;
    const kind: Shape["kind"] = isNamed(element, "p:pic") ? "picture" : isNamed(element, "p:grpSp") ? "group" : isNamed(element, "p:cxnSp") ? "line"
      : isNamed(element, "p:graphicFrame") ? all(element, "a:tbl").length ? "table" : all(element, "c:chart").length ? "chart" : "other"
      : holds === "title" || holds === "ctrTitle" ? "title" : holderOf(element) || kid(element, "p:nvSpPr", "p:cNvSpPr")?.getAttribute("txBox") === "1" ? "text" : "shape";
    return {
      id: Number(name.getAttribute("id")), kind, name: name.getAttribute("name") ?? "", text: this.words(path, element),
      x: part(place.x, across), y: part(place.y, down), width: part(place.width, across), height: part(place.height, down), turn: place.turn,
    };
  }

  /** A shape on a slide can leave its place to the layout, and that one to the master. */
  place(path: string, element: Element) {
    let own = frameOf(element);
    if (!own) for (const each of this.holders(path, element)) { own = frameOf(each); if (own) break; }
    const at = kid(own, "a:off"), size = kid(own, "a:ext");
    return { x: Number(at?.getAttribute("x") ?? 0), y: Number(at?.getAttribute("y") ?? 0), width: Number(size?.getAttribute("cx") ?? 0), height: Number(size?.getAttribute("cy") ?? 0), turn: Math.round(Number(own?.getAttribute("rot") ?? 0) / 60_000) };
  }

  /** The same place in the layout and in the master. */
  holders(path: string, element: Element): Element[] {
    const holder = holderOf(element), layout = this.file.linkedAs(path, "slideLayout"), master = layout && this.file.linkedAs(layout, "slideMaster");
    if (!holder || !layout) return [];
    const type = holder.getAttribute("type") ?? "obj", idx = holder.getAttribute("idx");
    const find = (at: string, fits: (each: Element) => boolean) => shapesIn(this.tree(at)).find(each => { const its = holderOf(each); return its && fits(its); });
    const same = (its: Element) => idx !== null && its.getAttribute("idx") === idx || (idx === null || /title/iu.test(type)) && (its.getAttribute("type") ?? "obj") === type;
    const group = /title$/iu.test(type) && type !== "subTitle" ? "title" : /^(?:dt|ftr|sldNum)$/u.test(type) ? type : "body";
    return [find(layout, same), master && find(master, its => (its.getAttribute("type") ?? "obj") === group)].filter(each => each !== undefined && each !== "") as Element[];
  }

  /** Whether the lines of this shape have a point in front when they say nothing else. */
  #hasPoints(path: string, element: Element, level: number): boolean {
    if (!holderOf(element)) return false;
    const points = (of: Element | undefined) => of && (kid(of, "a:buNone") ? false : kid(of, "a:buChar") || kid(of, "a:buAutoNum") ? true : undefined);
    for (const each of [element, ...this.holders(path, element)]) { const found = points(kid(each, "p:txBody", "a:lstStyle", `a:lvl${level + 1}pPr`)); if (found !== undefined) return found; }
    const layout = this.file.linkedAs(path, "slideLayout"), master = layout && this.file.linkedAs(layout, "slideMaster");
    const type = holderOf(element)!.getAttribute("type") ?? "obj";
    return !/title$/iu.test(type) && !/^(?:dt|ftr|sldNum)$/u.test(type) && master !== undefined && points(kid(this.file.root(master), "p:txStyles", "p:bodyStyle", `a:lvl${level + 1}pPr`)) === true;
  }

  words(path: string, element: Element): string {
    if (isNamed(element, "p:grpSp")) return shapesIn(element).map(each => { const text = this.words(path, each); return text && `[${nameOf(each)!.getAttribute("id")}] ${text}`; }).filter(Boolean).join("\n");
    const table = all(element, "a:tbl")[0];
    if (table && isNamed(element, "p:graphicFrame")) return kids(table, "a:tr").map(row => `| ${kids(row, "a:tc").map(cell => all(cell, "a:p").map(each => inline(each, this.file, path)).join("<br>")).join(" | ")} |`).join("\n");
    if (isNamed(element, "p:pic")) return nameOf(element)!.getAttribute("descr") ?? "";
    const body = kid(element, "p:txBody");
    if (!body) return "";
    return kids(body, "a:p").map(paragraph => {
      const own = kid(paragraph, "a:pPr"), level = Number(own?.getAttribute("lvl") ?? 0), text = inline(paragraph, this.file, path);
      const numbered = kid(own, "a:buAutoNum") !== undefined, pointed = numbered || kid(own, "a:buChar") !== undefined || !kid(own, "a:buNone") && this.#hasPoints(path, element, level);
      return text && `${"  ".repeat(level)}${numbered ? "1. " : pointed ? "- " : ""}${text}`;
    }).join("\n").replace(/\n+$/u, "");
  }

  notes(path: string) {
    const notes = this.file.linkedAs(path, "notesSlide");
    const body = notes && this.file.has(notes) && shapesIn(this.tree(notes)).find(each => holderOf(each)?.getAttribute("type") === "body");
    return body ? all(body, "a:p").map(each => inline(each, this.file, notes!)).join("\n").trim() : "";
  }
  setNotes(path: string, text: string) {
    const lines = text.split("\n").map(line => `<a:p>${line && `<a:r><a:rPr lang="en-US"/><a:t>${escaped(line)}</a:t></a:r>`}</a:p>`).join("");
    const known = this.file.linkedAs(path, "notesSlide");
    if (known) {
      this.file.edit(known);
      const body = shapesIn(this.tree(known)).find(each => holderOf(each)?.getAttribute("type") === "body"), holds = body && kid(body, "p:txBody");
      if (holds) { kids(holds, "a:p").forEach(drop); for (const each of linesFrom(holds, text)) holds.appendChild(each); return; }
    }
    let master = this.file.linkedAs(this.main, "notesMaster");
    if (!master) {
      master = "ppt/notesMasters/notesMaster1.xml";
      this.file.addPart(master, notesMaster, "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml");
      const look = this.file.free("ppt/theme/theme", "xml");
      this.file.addPart(look, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${theme()}`, "application/vnd.openxmlformats-officedocument.theme+xml");
      this.file.link(master, "theme", look);
      const root = this.file.edit(this.main);
      insert(root, make(root, "p:notesMasterIdLst", {}, make(root, "p:notesMasterId", { "r:id": this.file.link(this.main, "notesMaster", master) })), kid(root, "p:sldMasterIdLst")!.nextSibling);
    }
    const notes = this.file.free("ppt/notesSlides/notesSlide", "xml");
    this.file.addPart(notes, notesOf(lines), "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml");
    this.file.link(notes, "notesMaster", master);
    this.file.link(notes, "slide", path);
    this.file.link(path, "notesSlide", notes);
  }

  /** Puts a slide into the deck. `after` is the path of the slide before it, or nothing for the beginning. */
  #insert(path: string, after: string | undefined) {
    const root = this.file.edit(this.main), id = this.file.link(this.main, "slide", path);
    const list = kid(root, "p:sldIdLst") ?? putIn(root, make(root, "p:sldIdLst"), ["sldMasterIdLst", "notesMasterIdLst", "handoutMasterIdLst", "sldIdLst", "sldSz"]);
    const before = after === undefined ? undefined : this.#list.find(each => this.file.linked(this.main, attribute(each, "r:id")!) === after);
    const number = Math.max(255, ...kids(list).map(each => Number(each.getAttribute("id")))) + 1;
    const made = insert(list, make(list, "p:sldId", { id: number, "r:id": id }), before ? before.nextSibling : list.firstChild);
    // A deck can be cut into sections, and each names its slides.
    for (const section of all(root, "sectionLst").slice(0, 1).flatMap(each => kids(each))) {
      const slides = kid(section, "sldIdLst"), at = slides && kids(slides).find(each => !before || each.getAttribute("id") === before.getAttribute("id"));
      if (!slides || !at && before) continue;
      const copy = (at ?? make(root, "p:sldId")).cloneNode(true) as Element;
      copy.setAttribute("id", String(number));
      insert(slides, copy, before ? at!.nextSibling : slides.firstChild);
      break;
    }
    return made;
  }

  addSlide({ layout: name, title, body, second, notes }: NewSlide, after = this.paths.at(-1)) {
    const { layouts } = this, wanted = name ?? (second !== undefined ? "Two Content" : body !== undefined ? "Title and Content" : "Title Only");
    const layout = layouts.find(each => each.name.toLowerCase() === wanted.toLowerCase()) ?? (name === undefined ? this.#fitting(second !== undefined ? 2 : body !== undefined ? 1 : 0) : undefined);
    if (!layout) throw new Unreadable(`There is no layout "${wanted}". This deck has: ${layouts.map(({ name }) => name).join(", ")}.`);
    const path = this.file.free("ppt/slides/slide", "xml");
    this.file.addPart(path, blankSlide, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml");
    this.file.link(path, "slideLayout", layout.path);
    this.#insert(path, after);
    const tree = kid(this.file.edit(path), "p:cSld", "p:spTree")!, texts = { title, body: [body, second] };
    let id = 2;
    for (const each of shapesIn(this.tree(layout.path))) {
      const holder = holderOf(each), type = holder?.getAttribute("type") ?? "obj";
      if (!holder || /^(?:dt|ftr|sldNum)$/u.test(type)) continue;
      const text = /^(?:title|ctrTitle)$/u.test(type) ? texts.title : /^(?:obj|body|subTitle)$/u.test(type) ? texts.body.shift() : undefined;
      if (text === undefined) continue;
      const shape = add(tree, "p:sp", {}, make(tree, "p:nvSpPr", {}, make(tree, "p:cNvPr", { id: id, name: `${nameOf(each)!.getAttribute("name") ?? "Text"} ${id}` }), make(tree, "p:cNvSpPr", {}, make(tree, "a:spLocks", { noGrp: 1 })), make(tree, "p:nvPr", {}, make(tree, "p:ph", { type: holder.getAttribute("type") ?? undefined, idx: holder.getAttribute("idx") ?? undefined, sz: holder.getAttribute("sz") ?? undefined }))),
        make(tree, "p:spPr"), make(tree, "p:txBody", {}, make(tree, "a:bodyPr"), make(tree, "a:lstStyle"), make(tree, "a:p")));
      id++;
      this.setText(path, shape, text);
    }
    const left = [texts.body.filter(each => each !== undefined).length > 0 && "text"].filter(Boolean);
    if (left.length) throw new Unreadable(`The layout "${layout.name}" has no place for that much text. Take "Two Content", or add a text of its own.`);
    if (notes) this.setNotes(path, notes);
    return path;
  }
  /** A layout with a title and so many places for text, in a deck with names of its own. */
  #fitting(places: number) {
    const count = (path: string) => { const types = shapesIn(this.tree(path)).flatMap(each => holderOf(each)?.getAttribute("type") ?? (holderOf(each) ? "obj" : [])); return types.includes("title") ? types.filter(type => /^(?:obj|body)$/u.test(type)).length : -1; };
    return this.layouts.find(({ path }) => count(path) === places) ?? this.layouts.find(({ path }) => count(path) > places) ?? this.layouts[0];
  }

  copySlide(path: string) {
    const { file } = this, made = file.free("ppt/slides/slide", "xml");
    file.addPart(made, file.bytes(path)!, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml");
    let text = new TextDecoder().decode(file.bytes(made));
    for (const { id, type, target, path: to } of file.links(path)) {
      if (type === "notesSlide" || type === "comments") continue;
      let goes = to;
      if (type === "chart" && to) {
        goes = file.free("ppt/charts/chart", "xml");
        file.addPart(goes, file.bytes(to)!, "application/vnd.openxmlformats-officedocument.drawingml.chart+xml");
        let chart = new TextDecoder().decode(file.bytes(goes));
        for (const link of file.links(to)) if (link.path) chart = chart.replaceAll(`"${link.id}"`, `"~${file.link(goes, link.type, link.path)}"`);
        file.put(goes, chart.replace(/"~(rId\d+)"/gu, '"$1"'));
      }
      const next = goes ? file.link(made, type, goes) : file.link(made, type, target, { web: true });
      text = text.replaceAll(`"${id}"`, `"~${next}"`);
    }
    file.put(made, text.replace(/"~(rId\d+)"/gu, '"$1"'));
    this.#insert(made, path);
    const notes = this.notes(path);
    if (notes) this.setNotes(made, notes);
    return made;
  }

  removeSlide(path: string) {
    const entry = this.#list.find(each => this.file.linked(this.main, attribute(each, "r:id")!) === path)!;
    if (this.#list.length === 1) throw new Unreadable("A deck keeps at least one slide.");
    const root = this.file.edit(this.main);
    for (const each of all(root, "sectionLst").flatMap(list => all(list, "sldId"))) if (each.getAttribute("id") === entry.getAttribute("id")) drop(each);
    this.file.unlink(this.main, attribute(entry, "r:id")!);
    drop(entry);
    const notes = this.file.linkedAs(path, "notesSlide");
    if (notes) this.file.remove(notes);
    this.file.remove(path);
  }

  moveSlide(path: string, to: number) {
    this.file.edit(this.main);
    const list = this.#list, entry = list.find(each => this.file.linked(this.main, attribute(each, "r:id")!) === path)!, others = list.filter(each => each !== entry);
    insert(entry.parentNode!, entry, others[Math.max(0, to - 1)]);
    // PowerPoint shows the slides in the order of the sections, so they go into one.
    drop(all(this.file.root(this.main), "sectionLst")[0]?.parentNode as Element | undefined);
  }

  shape(path: string, id: number): Element {
    const found = [...all(this.tree(path), "*")].find(each => /^(?:sp|pic|graphicFrame|grpSp|cxnSp)$/u.test(each.localName!) && nameOf(each)?.getAttribute("id") === String(id));
    if (!found) throw new Unreadable(`This slide has no shape ${id}. It has: ${shapesIn(this.tree(path)).map(each => nameOf(each)!.getAttribute("id")).join(", ")}.`);
    return found;
  }
  nextId = (path: string) => Math.max(1, ...[...all(this.tree(path), "cNvPr")].map(each => Number(each.getAttribute("id")) || 0)) + 1;

  setText(path: string, shape: Element, text: string) {
    this.file.edit(path);
    let body = kid(shape, "p:txBody")!;
    if (!body) {
      if (!isNamed(shape, "p:sp")) throw new Unreadable("That shape can't have text. A table takes `row`, `column` and `text`.");
      body = add(shape, "p:txBody", {}, make(shape, "a:bodyPr", { wrap: "square", anchor: "ctr" }), make(shape, "a:lstStyle"), make(shape, "a:p", {}, make(shape, "a:pPr", { algn: "ctr" })));
    }
    // PowerPoint works out again how small the text has to be.
    setAll(kid(body, "a:bodyPr", "a:normAutofit") ?? body, { fontScale: undefined, lnSpcReduction: undefined });
    const old = kids(body, "a:p"), pointed = this.#hasPoints(path, shape, 0);
    const made = linesFrom(body, text, { like: old[0], pointed, link: href => this.file.link(path, "hyperlink", href, { web: true }) });
    old.forEach(drop);
    for (const each of made) body.appendChild(each);
  }

  format(path: string, shape: Element, { bold, italic, underline, size, color, font, align, vertical, fill, line, lineWidth, bullets }: ShapeFormat) {
    this.file.edit(path);
    const near = shape, solid = (value: string) => make(near, "a:solidFill", {}, make(near, "a:srgbClr", { val: hex(value) }));
    for (const paragraph of all(shape, "a:p")) {
      for (const run of [...kids(paragraph, "a:r"), ...kids(paragraph, "a:fld")]) dress(kid(run, "a:rPr") ?? insert(run, make(near, "a:rPr", { lang: "en-US" }), run.firstChild));
      const end = kid(paragraph, "a:endParaRPr");
      if (end) dress(end);
      if (align === undefined && bullets === undefined) continue;
      const own = kid(paragraph, "a:pPr") ?? insert(paragraph, make(near, "a:pPr"), paragraph.firstChild);
      if (align) setAll(own, { algn: { left: "l", center: "ctr", right: "r" }[align] });
      if (bullets !== undefined) {
        for (const each of ["a:buNone", "a:buChar", "a:buAutoNum"]) drop(kid(own, each));
        if (bullets) { putIn(own, make(near, "a:buChar", { char: "•" }), paragraphOrder); setAll(own, { marL: 285750 * (Number(own.getAttribute("lvl") ?? 0) + 1), indent: -285750 }); }
        else { putIn(own, make(near, "a:buNone"), paragraphOrder); setAll(own, { marL: 0, indent: 0 }); }
      }
    }
    function dress(properties: Element) {
      setAll(properties, { ...bold !== undefined && { b: bold ? 1 : 0 }, ...italic !== undefined && { i: italic ? 1 : 0 }, ...underline !== undefined && { u: underline ? "sng" : "none" }, ...size !== undefined && { sz: Math.round(size * 100) } });
      if (color !== undefined) { for (const each of fills) drop(kid(properties, each)); putIn(properties, solid(color), textOrder); }
      if (font !== undefined) for (const name of ["a:latin", "a:ea"]) putIn(properties, make(near, name, { typeface: font }), textOrder);
    }
    if (vertical) for (const each of all(shape, "a:bodyPr")) setAll(each, { anchor: { top: "t", middle: "ctr", bottom: "b" }[vertical] });
    if (fill === undefined && line === undefined && lineWidth === undefined) return;
    const look = kid(shape, "p:spPr");
    if (!look) throw new Unreadable("That shape has no fill and no line.");
    if (fill !== undefined) { for (const each of fills) drop(kid(look, each)); putIn(look, fill === "none" ? make(near, "a:noFill") : solid(fill), shapeOrder); }
    if (line !== undefined || lineWidth !== undefined) {
      const own = kid(look, "a:ln") ?? putIn(look, make(near, "a:ln"), shapeOrder);
      if (lineWidth !== undefined) setAll(own, { w: Math.round(lineWidth * emuPerPoint) });
      if (line !== undefined) { for (const each of fills) drop(kid(own, each)); insert(own, line === "none" ? make(near, "a:noFill") : solid(line), own.firstChild); }
    }
  }

  move(path: string, shape: Element, { x, y, width, height, turn }: Place & { turn?: number }) {
    this.file.edit(path);
    const now = this.place(path, shape), { width: across, height: down } = this.size;
    const own = frameOf(shape) ?? newFrame(shape);
    const part = (value: number | undefined, of: number, before: number) => value === undefined ? before : Math.round(value / 100 * of);
    const next = { x: part(x, across, now.x), y: part(y, down, now.y), width: Math.max(0, part(width, across, now.width)), height: Math.max(0, part(height, down, now.height)) };
    for (const name of ["a:off", "a:ext"]) if (!kid(own, name)) putIn(own, make(shape, name), ["off", "ext", "chOff", "chExt"]);
    setAll(kid(own, "a:off")!, { x: next.x, y: next.y });
    setAll(kid(own, "a:ext")!, { cx: next.width, cy: next.height });
    if (turn !== undefined) setAll(own, { rot: turn % 360 ? Math.round((turn % 360 + 360) % 360 * 60_000) : undefined });
    const table = isNamed(shape, "p:graphicFrame") && all(shape, "a:tbl")[0];
    if (table && now.width && width !== undefined) for (const each of all(table, "a:gridCol")) setAll(each, { w: Math.round(Number(each.getAttribute("w")) * next.width / now.width) });
    if (table && now.height && height !== undefined) for (const each of kids(table, "a:tr")) setAll(each, { h: Math.round(Number(each.getAttribute("h")) * next.height / now.height) });
  }

  /** Puts a shape on a slide from its XML. `{id}` in it is its number, and `{frame}` its place. */
  put(path: string, { x = 10, y = 25, width = 40, height = 30 }: Place, xml: string) {
    const tree = kid(this.file.edit(path), "p:cSld", "p:spTree")!, { width: across, height: down } = this.size, id = this.nextId(path);
    const frame = `<a:off x="${Math.round(x / 100 * across)}" y="${Math.round(y / 100 * down)}"/><a:ext cx="${Math.round(width / 100 * across)}" cy="${Math.round(height / 100 * down)}"/>`;
    const made = parse(`<p:it xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${xml.replaceAll("{id}", String(id)).replaceAll("{frame}", frame)}</p:it>`);
    return insert(tree, tree.ownerDocument!.importNode(kids(made.documentElement!)[0]!, true), kid(tree, "p:extLst"));
  }

  addShape(path: string, kind: ShapeKind, text: string | undefined, format: ShapeFormat | undefined, place: Place) {
    if (kind === "line") {
      const line = this.put(path, { height: 0, ...place }, `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="{id}" name="Line {id}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm>{frame}</a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`);
      if (format) this.format(path, line, format);
      return line;
    }
    const plain = kind === "text", form = { text: "rect", rectangle: "rect", rounded: "roundRect", ellipse: "ellipse", triangle: "triangle", arrow: "rightArrow", chevron: "chevron" }[kind];
    const shape = this.put(path, { ...plain && { height: 12 }, ...place }, `<p:sp><p:nvSpPr><p:cNvPr id="{id}" name="${plain ? "Text" : "Shape"} {id}"/><p:cNvSpPr${plain ? ` txBox="1"` : ""}/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>{frame}</a:xfrm><a:prstGeom prst="${form}"><a:avLst/></a:prstGeom>${plain ? "<a:noFill/>" : `<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln>`}</p:spPr>`
      + `<p:txBody><a:bodyPr wrap="square" ${plain ? "" : `anchor="ctr"`}><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr${plain ? "" : ` algn="ctr"`}/><a:r><a:rPr lang="en-US" sz="1800">${plain ? "" : `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>`}</a:rPr><a:t></a:t></a:r></a:p></p:txBody></p:sp>`);
    this.setText(path, shape, text ?? "");
    if (format) this.format(path, shape, format);
    return shape;
  }

  addPicture(path: string, picture: Picture, { x, y, width, height }: Place) {
    const size = sizeOfPicture(picture.data), { width: across, height: down } = this.size, ratio = size.height / size.width * across / down;
    // It keeps its form, and fits into the place that was asked for.
    let wide = width ?? (height !== undefined ? height / ratio : Math.min(60, 60 / ratio)), tall = wide * ratio;
    if (width !== undefined && height !== undefined && tall > height) { wide = height / ratio; tall = height; }
    const link = this.file.link(path, "image", this.file.addPicture("ppt/media", picture));
    const left = x === undefined ? (100 - wide) / 2 : width === undefined ? x : x + (width - wide) / 2;
    return this.put(path, { x: left, y: y ?? 24, width: wide, height: tall }, `<p:pic><p:nvPicPr><p:cNvPr id="{id}" name="Picture {id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${link}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm>{frame}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);
  }

  addTable(path: string, rows: string[][], place: Place) {
    const columns = Math.max(...rows.map(row => row.length)), { width = 90, height = Math.min(64, rows.length * 8) } = place, { width: across, height: down } = this.size;
    if (!rows.length || !columns) throw new Unreadable("A table needs rows.");
    const each = Math.round(width / 100 * across / columns), tall = Math.round(height / 100 * down / rows.length);
    const edge = (name: string, color: string, thick: number) => `<a:${name} w="${thick}"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill></a:${name}>`, none = (name: string) => `<a:${name} w="0"><a:noFill/></a:${name}>`;
    const cell = (head: boolean, last: boolean) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1600" b="${head ? 1 : 0}"><a:solidFill><a:schemeClr val="${head ? "tx2" : "tx1"}"/></a:solidFill></a:rPr><a:t></a:t></a:r></a:p></a:txBody><a:tcPr anchor="ctr">${none("lnL")}${none("lnR")}${head ? edge("lnT", "accent1", 12700) : none("lnT")}${head || last ? edge("lnB", "accent1", 12700) : `<a:lnB w="6350"><a:solidFill><a:srgbClr val="D5DBE3"/></a:solidFill></a:lnB>`}${head ? `<a:solidFill><a:schemeClr val="bg2"/></a:solidFill>` : "<a:noFill/>"}</a:tcPr></a:tc>`;
    const frame = this.put(path, { x: 5, y: 24, ...place, width, height }, `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="{id}" name="Table {id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm>{frame}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${`<a:gridCol w="${each}"/>`.repeat(columns)}</a:tblGrid>${rows.map((_, at) => `<a:tr h="${tall}">${cell(at === 0, at === rows.length - 1).repeat(columns)}</a:tr>`).join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`);
    rows.forEach((row, at) => row.forEach((text, column) => this.setCell(path, frame, at + 1, column + 1, text)));
    // Numbers stand under each other.
    for (let column = 1; column < columns; column++) if (rows.length > 1 && rows.slice(1).every(row => /^[\s\d.,%+$€£¥–-]*$/u.test(row[column] ?? ""))) for (const row of kids(all(frame, "a:tbl")[0]!, "a:tr")) for (const each of all(kids(row, "a:tc")[column]!, "a:p")) setAll(kid(each, "a:pPr") ?? insert(each, make(each, "a:pPr"), each.firstChild), { algn: "r" });
    return frame;
  }
  setCell(path: string, shape: Element, row: number, column: number, text: string) {
    const table = all(shape, "a:tbl")[0], cell = table && kids(kids(table, "a:tr")[row - 1] ?? table, "a:tc")[column - 1], body = kid(cell, "a:txBody");
    if (!body) throw new Unreadable(`There is no cell in row ${row}, column ${column} of that shape.`);
    this.file.edit(path);
    const old = kids(body, "a:p"), made = linesFrom(body, text, { like: old[0], link: href => this.file.link(path, "hyperlink", href, { web: true }) });
    old.forEach(drop);
    for (const each of made) body.appendChild(each);
  }

  addChart(path: string, chart: Chart, place: Place) {
    const rows = chart.rows ?? [];
    const link = this.file.link(path, "chart", chartPart(this.file, "ppt", chart, { font: 1400, themed: true, source: sourceOfRows(rows), workbook: makeWorkbook([{ name: "Sheet1", rows, plain: true }]) }));
    return this.put(path, { x: 5, y: 23, width: 90, height: 66, ...place }, `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="{id}" name="Chart {id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>{frame}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${link}"/></a:graphicData></a:graphic></p:graphicFrame>`);
  }

  /** The colors and the font of the whole deck. */
  setLook({ accent, font, dark }: DeckLook) {
    for (const { path: master } of this.file.links(this.main).filter(({ type }) => type === "slideMaster")) {
      const path = this.file.linkedAs(master!, "theme");
      if (!path) continue;
      const root = this.file.edit(path);
      if (accent !== undefined) for (const name of ["a:accent1", "a:dk2"]) { const color = kid(root, "a:themeElements", "a:clrScheme", name); if (color) { kids(color).forEach(drop); add(color, "a:srgbClr", { val: hex(accent) }); } }
      if (font !== undefined) for (const each of all(root, "a:latin")) setAll(each, { typeface: font });
      if (dark !== undefined) setAll(kid(this.file.edit(master!), "p:clrMap")!, dark ? { bg1: "dk1", tx1: "lt1", bg2: "dk2", tx2: "lt2" } : { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" });
    }
  }
}

const shapeNames = /^(?:sp|pic|graphicFrame|grpSp|cxnSp)$/u;
/** The shapes that stand directly on a slide or in a group. A newer kind has an older one beside it, for programs that don't know it. */
export const shapesIn = (tree: Element): Element[] => kids(tree).flatMap(each => shapeNames.test(each.localName!) ? [each] : each.localName === "AlternateContent" ? shapesIn(kid(each, "Choice") ?? each) : []);
const nameOf = (shape: Element) => kid(kids(shape)[0], "p:cNvPr");
const holderOf = (shape: Element) => kid(kids(shape)[0], "p:nvPr", "p:ph");
const frameOf = (shape: Element) => isNamed(shape, "p:graphicFrame") ? kid(shape, "p:xfrm") : kid(shape, isNamed(shape, "p:grpSp") ? "p:grpSpPr" : "p:spPr", "a:xfrm");
function newFrame(shape: Element) {
  const look = kid(shape, "p:spPr") ?? kid(shape, "p:grpSpPr");
  return look ? putIn(look, make(shape, "a:xfrm"), shapeOrder) : putIn(shape, make(shape, "p:xfrm"), ["nvGraphicFramePr", "xfrm"]);
}

function inline(paragraph: Element, file: OfficeFile, path: string) {
  type Piece = { text: string; bold: boolean; italic: boolean; link?: string };
  const pieces: Piece[] = [];
  for (const each of kids(paragraph)) {
    if (isNamed(each, "a:br")) { pieces.push({ text: "\u000b", bold: false, italic: false }); continue; }
    if (!isNamed(each, "a:r") && !isNamed(each, "a:fld")) continue;
    const look = kid(each, "a:rPr"), id = attribute(kid(look, "a:hlinkClick"), "r:id"), target = id && file.links(path).find(link => link.id === id && !link.path)?.target;
    const piece: Piece = { text: kid(each, "a:t")?.textContent ?? "", bold: look?.getAttribute("b") === "1", italic: look?.getAttribute("i") === "1", ...target && { link: target } }, last = pieces.at(-1);
    if (last && last.bold === piece.bold && last.italic === piece.italic && last.link === piece.link) last.text += piece.text; else pieces.push(piece);
  }
  return pieces.map(({ text, bold, italic, link }) => {
    const [, before = "", words = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(text)!;
    if (!words) return text;
    const marks = `${bold ? "**" : ""}${italic ? "*" : ""}`, marked = `${marks}${words}${[...marks].reverse().join("")}`;
    return `${before}${link ? `[${marked}](${link})` : marked}${after}`;
  }).join("").replaceAll("\u000b", "<br>");
}

/** Paragraphs from lines. `- ` is a point, `1. ` a number, and two spaces in front go one level down. */
function linesFrom(near: Element, text: string, { like, pointed = false, link }: { like?: Element; pointed?: boolean; link?: (href: string) => string } = {}) {
  const look = like && kid(like, "a:pPr"), dress = like && (kid(kids(like, "a:r")[0] ?? kids(like, "a:fld")[0], "a:rPr") ?? kid(like, "a:endParaRPr"));
  return text.replace(/\n+$/u, "").split("\n").map(line => {
    const [, space = "", sign, words = ""] = /^(\s*)(?:([-*•]|\d+[.)])\s+)?(.*)$/u.exec(line)!;
    const level = sign ? Math.min(4, Math.floor(space.replaceAll("\t", "  ").length / 2)) : 0;
    const own = look ? look.cloneNode(true) as Element : make(near, "a:pPr");
    setAll(own, { lvl: level || undefined, marL: undefined, indent: undefined });
    for (const each of ["a:buNone", "a:buChar", "a:buAutoNum"]) drop(kid(own, each));
    if (sign && /\d/u.test(sign)) { putIn(own, make(near, "a:buAutoNum", { type: "arabicPeriod" }), paragraphOrder); setAll(own, { marL: 342900 * (level + 1), indent: -342900 }); }
    else if (sign && !pointed) { putIn(own, make(near, "a:buChar", { char: level % 2 ? "–" : "•" }), paragraphOrder); setAll(own, { marL: 285750 * (level + 1), indent: -285750 }); }
    else if (!sign && pointed && words) { putIn(own, make(near, "a:buNone"), paragraphOrder); setAll(own, { marL: 0, indent: 0 }); }
    // Words with marks of their own say what is bold. Others stay as they were.
    const tokens = marked.Lexer.lexInline(words), marks = tokens.some(({ type }) => type === "strong" || type === "em");
    const run = (text: string, { bold, italic, href }: { bold?: boolean; italic?: boolean; href?: string }) => {
      const properties = dress ? make(near, "a:rPr") : make(near, "a:rPr", { lang: "en-US" });
      if (dress) { for (const { name, value } of [...dress.attributes]) if (!/^(?:b|i|u|err|dirty|xmlns.*)$/u.test(name)) properties.setAttribute(name, value); for (const each of kids(dress)) if (!isNamed(each, "a:hlinkClick")) properties.appendChild(each.cloneNode(true)); }
      const was = (name: string) => dress?.getAttribute(name) === "1" && !marks;
      setAll(properties, { b: bold || was("b") ? 1 : undefined, i: italic || was("i") ? 1 : undefined });
      if (href && link) putIn(properties, make(near, "a:hlinkClick", { "r:id": link(href) }), textOrder);
      return make(near, "a:r", {}, properties, make(near, "a:t", {}, text));
    };
    const runs = (tokens: Token[], look: { bold?: boolean; italic?: boolean; href?: string } = {}): Element[] => tokens.flatMap(token => {
      switch (token.type) {
        case "strong": return runs(token.tokens!, { ...look, bold: true });
        case "em": return runs(token.tokens!, { ...look, italic: true });
        case "link": return runs(token.tokens!, { ...look, ...link && /^(?:https?:|mailto:)/iu.test((token as Tokens.Link).href) && { href: (token as Tokens.Link).href } });
        case "html": return /^<br\s*\/?>$/iu.test(token.raw) ? [make(near, "a:br")] : [run(token.raw, look)];
        case "text": case "escape": case "codespan": return "tokens" in token && token.tokens?.length ? runs(token.tokens, look) : [run(unescaped((token as Tokens.Text).text), look)];
        default: return "tokens" in token && token.tokens?.length ? runs(token.tokens, look) : [run(token.raw, look)];
      }
    });
    const end = dress && make(near, "a:endParaRPr", { lang: "en-US", sz: dress.getAttribute("sz") ?? undefined });
    return make(near, "a:p", {}, own, ...runs(tokens), !words && end);
  });
}
const unescaped = (text: string) => text.replace(/&(lt|gt|quot|#39|amp);/gu, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]!);

export function changeSlides(bytes: Uint8Array, changes: SlideChange[], findPicture?: (name: string) => Picture): Uint8Array {
  const deck = new Deck(bytes);
  // A number means the slide that had it when the deck was read, also after others came or went in the same call.
  const { paths } = deck;
  applyTo(deck, paths, changes, findPicture);
  return deck.file.save();
}

function applyTo(deck: Deck, paths: string[], changes: SlideChange[], findPicture?: (name: string) => Picture) {
  const at = (number: number) => { const path = paths[number - 1]; if (!path || !deck.file.has(path)) throw new Unreadable(`There is no slide ${number}. The deck has ${paths.length}.`); return path; };
  /** New slides stand in the order they were asked for. */
  const last = new Map<string, string>();
  for (const change of changes) {
    if ("theme" in change) deck.setLook(change.theme);
    else if ("addSlide" in change) {
      const after = change.after === undefined ? deck.paths.at(-1) : change.after === 0 ? undefined : at(change.after);
      last.set(after ?? "", addWhole(deck, change.addSlide, findPicture, change.after === undefined ? after : last.get(after ?? "") ?? after));
    } else if ("replace" in change) {
      let count = 0;
      for (const path of change.slide === undefined ? deck.paths : [at(change.slide)]) for (const each of all(deck.tree(path), "a:p")) { const found = replaceIn(each, change.replace, change.with); if (found) deck.file.edit(path); count += found; }
      if (!count) throw new Unreadable(`"${change.replace}" is not ${change.slide === undefined ? "in the deck" : `on slide ${change.slide}`}. Give the words exactly, without the marks of Markdown.`);
    } else {
      const path = at(change.slide);
      if ("removeSlide" in change) deck.removeSlide(path);
      else if ("copySlide" in change) deck.copySlide(path);
      else if ("moveTo" in change) deck.moveSlide(path, change.moveTo);
      else if ("notes" in change) deck.setNotes(path, change.notes);
      else if ("background" in change) setBackground(deck, path, change.background);
      else if ("add" in change) deck.addShape(path, change.add, change.text, change.format, change);
      else if ("picture" in change) deck.addPicture(path, pictureFrom(findPicture, change.picture), change);
      else if ("table" in change) deck.addTable(path, change.table, change);
      else if ("chart" in change) deck.addChart(path, change.chart, change);
      else {
        const shape = deck.shape(path, change.shape);
        if ("row" in change && "column" in change) deck.setCell(path, shape, change.row, change.column, change.text);
        else if ("addRow" in change) {
          const table = all(shape, "a:tbl")[0], rows = table && kids(table, "a:tr"), before = rows?.[(change.row ?? rows.length) - 1];
          if (!table || !before) throw new Unreadable("There is no such row in that shape.");
          deck.file.edit(path);
          const made = (before === rows[0] && rows[1] ? rows[1] : before).cloneNode(true) as Element;
          insert(table, made, before.nextSibling);
          kids(made, "a:tc").forEach((_, column) => deck.setCell(path, shape, kids(table, "a:tr").indexOf(made) + 1, column + 1, change.addRow[column] ?? ""));
        } else if ("deleteRow" in change) { const table = all(shape, "a:tbl")[0], row = table && kids(table, "a:tr")[change.deleteRow - 1]; if (!row) throw new Unreadable("There is no such row in that shape."); deck.file.edit(path); drop(row); }
        else if ("text" in change) deck.setText(path, shape, change.text);
        else if ("format" in change) deck.format(path, shape, change.format);
        else if ("move" in change) deck.move(path, shape, change.move);
        else if ("order" in change) { deck.file.edit(path); const tree = shape.parentNode as Element; insert(tree, shape, change.order === "front" ? kid(tree, "p:extLst") ?? null : shapesIn(tree)[0]!); }
        else if ("copy" in change) {
          const made = shape.cloneNode(true) as Element, id = deck.nextId(path);
          deck.file.edit(path);
          [nameOf(made)!, ...all(made, "p:cNvPr").filter(each => each !== nameOf(made))].forEach((each, more) => each.setAttribute("id", String(id + more)));
          drop(holderOf(made));
          const place = deck.describe(path, shape);
          insert(shape.parentNode!, made, shape.nextSibling);
          deck.move(path, made, { x: place.x + 3, y: place.y + 4, width: place.width, height: place.height });
        } else if ("remove" in change) { deck.file.edit(path); drop(shape); }
      }
    }
  }
}

const pictureFrom = (find: ((name: string) => Picture) | undefined, name: string) => { if (!find) throw new Unreadable("There is no picture to put in."); return find(name); };
function setBackground(deck: Deck, path: string, color: string) {
  const holds = kid(deck.file.edit(path), "p:cSld")!;
  drop(kid(holds, "p:bg"));
  insert(holds, make(holds, "p:bg", {}, make(holds, "p:bgPr", {}, make(holds, "a:solidFill", {}, make(holds, "a:srgbClr", { val: hex(color) })), make(holds, "a:effectLst"))), holds.firstChild);
}

function replaceIn(paragraph: Element, old: string, next: string) {
  let count = 0, from = 0;
  for (;;) {
    const texts = all(paragraph, "a:t"), whole = texts.map(each => each.textContent ?? "").join(""), at = old ? whole.indexOf(old, from) : -1;
    if (at < 0) return count;
    let start = 0, put = false;
    for (const each of texts) {
      const text = each.textContent ?? "", end = start + text.length;
      if (end > at && start < at + old.length) { setText(each, text.slice(0, Math.max(0, at - start)) + (put ? "" : next) + text.slice(Math.max(0, at + old.length - start))); put = true; }
      start = end;
    }
    count++;
    from = at + next.length;
  }
}

/** The deck as the assistant reads it: every slide with its shapes, where they stand and what they say. */
export function slidesText(bytes: Uint8Array, only?: number) {
  const deck = new Deck(bytes), slides = deck.slides;
  if (only !== undefined && !slides[only - 1]) throw new Unreadable(`There is no slide ${only}. The deck has ${slides.length}.`);
  return [
    `${slides.length} ${slides.length === 1 ? "slide" : "slides"}. Layouts: ${deck.layouts.map(({ name }) => name).join(", ")}. Places are in hundredths of the slide: x, y, width, height.`,
    ...slides.filter(({ number }) => only === undefined || number === only).map(({ number, layout, hidden, shapes, notes }) => [
      `\n## Slide ${number} (${layout}${hidden ? ", hidden" : ""})`,
      ...shapes.map(({ id, kind, name, text, x, y, width, height, turn }) => `[${id}] ${kind}${kind === "other" ? ` ${name}` : ""} at ${x}, ${y}, ${width}, ${height}${turn ? `, turned ${turn}°` : ""}${text ? text.includes("\n") ? `:\n${text}` : `: ${text}` : ""}`),
      ...notes ? [`Notes: ${notes}`] : [],
    ].join("\n")),
  ].join("\n");
}

export type NewSlide = { layout?: string; title?: string; body?: string; second?: string; notes?: string; table?: string[][]; chart?: Chart; picture?: string; background?: string };
/** A slide with everything on it. What is shown stands beside the words, or has the whole place. */
function addWhole(deck: Deck, { table, chart, picture, background, ...slide }: NewSlide, findPicture?: (name: string) => Picture, after?: string) {
  const shown = table ?? chart ?? picture, beside = shown !== undefined && slide.body !== undefined;
  const path = deck.addSlide({ ...slide, ...slide.layout === undefined && beside && { layout: "Two Content" } }, after);
  const place = beside ? { x: 51.5, y: 23, width: 43.5, height: 64 } : { x: 5, y: 23, width: 90, height: 64 };
  if (table) deck.addTable(path, table, { ...place, height: Math.min(64, table.length * 8) });
  if (chart) deck.addChart(path, chart, place);
  if (picture !== undefined) deck.addPicture(path, pictureFrom(findPicture, picture), place);
  if (background !== undefined) setBackground(deck, path, background);
  return path;
}
/** A new deck. The first slide has the layout of a title, unless it says another. */
export function makeSlides({ slides: [first, ...slides], look }: { slides: NewSlide[]; look?: DeckLook }, findPicture?: (name: string) => Picture): Uint8Array {
  const deck = new Deck(blankSlides(look));
  if (!first) throw new Unreadable("A deck needs at least one slide.");
  const { layout, second, table, chart, picture } = first;
  addWhole(deck, { ...first, ...(layout ?? second ?? table ?? chart ?? picture) === undefined && { layout: "Title Slide" } }, findPicture);
  for (const slide of slides) addWhole(deck, slide, findPicture);
  return deck.file.save();
}
/** The next slides of a deck. */
export function moreSlides(bytes: Uint8Array, slides: NewSlide[], findPicture?: (name: string) => Picture): Uint8Array {
  const deck = new Deck(bytes);
  for (const slide of slides) addWhole(deck, slide, findPicture);
  return deck.file.save();
}
