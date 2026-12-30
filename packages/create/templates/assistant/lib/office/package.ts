import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { Unreadable } from "./unreadable.ts";
import { Document, parseXml, writeXml, type Element, type Node } from "./xml.ts";

// A Word, Excel or PowerPoint file is a zip of XML files. Everything here changes only the part that it has to, so what
// this app doesn't know about stays in the file as it was. It runs in the browser and on the server.

export type { Element };
export { Document };

const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
/** The names that these files use. `w:p` here is a paragraph of Word, whatever the file itself calls it. */
const spaces: Record<string, string> = {
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  x: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  c: "http://schemas.openxmlformats.org/drawingml/2006/chart",
  pic: "http://schemas.openxmlformats.org/drawingml/2006/picture",
  wp: "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  xdr: "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing",
  r: relationships,
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types",
  xml: "http://www.w3.org/XML/1998/namespace",
};

/** Bytes of one file when it is unpacked. A small zip can hold an enormous one. */
const largest = 400_000_000;

export class OfficeFile {
  #parts: Map<string, Uint8Array>;
  #read = new Map<string, Document>();
  #changed = new Set<string>();

  constructor(bytes: Uint8Array) {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Unreadable("It has a password, or it is in the format from before 2007. Save it again without a password, as .docx, .xlsx or .pptx.");
    let size = 0;
    try {
      this.#parts = new Map(Object.entries(unzipSync(bytes, { filter: ({ originalSize }) => { size += originalSize; if (size > largest) throw new Unreadable("What is in it is too big."); return true; } })).filter(([name]) => !name.endsWith("/")));
    } catch (error) {
      throw error instanceof Unreadable ? error : new Unreadable("It is damaged, or it is not an Office file.");
    }
    if (!this.has("[Content_Types].xml")) throw new Unreadable("It is not an Office file.");
  }

  has = (path: string) => this.#parts.has(path);
  names = () => [...this.#parts.keys()];
  bytes = (path: string) => this.#changed.has(path) ? strToU8(write(this.#read.get(path)!)) : this.#parts.get(path);

  /** The part that the others hang on. Its name is not the same in every program. */
  get main() { return this.#main ??= this.links("").find(({ type }) => type === "officeDocument")?.path ?? ""; }
  #main?: string;

  /** One part to look at. */
  xml(path: string): Document {
    const known = this.#read.get(path);
    if (known) return known;
    const bytes = this.#parts.get(path);
    if (!bytes) throw new Unreadable(`A part of it is missing: ${path}.`);
    const document = parse(strFromU8(bytes));
    this.#read.set(path, document);
    return document;
  }
  root = (path: string) => this.xml(path).documentElement!;

  /** One part to change. */
  edit(path: string) {
    const root = this.root(path);
    this.#changed.add(path);
    return root;
  }

  put(path: string, content: Uint8Array | string) {
    this.#read.delete(path);
    this.#changed.delete(path);
    this.#parts.set(path, typeof content === "string" ? strToU8(content) : content);
  }

  remove(path: string) {
    this.#read.delete(path);
    this.#changed.delete(path);
    this.#parts.delete(path);
    this.#parts.delete(relsOf(path));
    const types = this.edit("[Content_Types].xml");
    for (const each of kids(types, "ct:Override")) if (each.getAttribute("PartName") === `/${path}`) types.removeChild(each);
  }

  /** What a part points to, such as the pictures of a slide. `path` is where each one is in the zip. */
  links(path: string): { id: string; type: string; target: string; path?: string }[] {
    const rels = relsOf(path);
    if (!this.has(rels)) return [];
    return kids(this.root(rels), "rel:Relationship").map(each => {
      const target = each.getAttribute("Target") ?? "";
      return { id: each.getAttribute("Id")!, type: each.getAttribute("Type")!.split("/").at(-1)!, target, ...each.getAttribute("TargetMode") !== "External" && { path: resolve(path, target) } };
    });
  }
  /** Where a link goes, by its id. */
  linked = (path: string, id: string | null) => this.links(path).find(each => each.id === id)?.path;
  /** The first part of a kind that a part points to. */
  linkedAs = (path: string, type: string) => this.links(path).find(each => each.type === type)?.path;

  /** Points from one part to another, or to an address on the web. Answers the id for `r:id`. */
  link(from: string, type: string, target: string, { web = false } = {}) {
    const rels = relsOf(from);
    if (!this.has(rels)) this.put(rels, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${spaces.rel}"/>`);
    const root = this.edit(rels);
    const taken = new Set(kids(root, "rel:Relationship").map(each => each.getAttribute("Id")));
    let count = taken.size + 1;
    while (taken.has(`rId${count}`)) count++;
    add(root, "rel:Relationship", { Id: `rId${count}`, Type: `${relationships}/${type}`, Target: web ? target : `/${target}`, ...web && { TargetMode: "External" } });
    return `rId${count}`;
  }

  unlink(from: string, id: string) {
    if (!this.has(relsOf(from))) return;
    const root = this.edit(relsOf(from));
    for (const each of kids(root, "rel:Relationship")) if (each.getAttribute("Id") === id) root.removeChild(each);
  }

  /** Adds a part, and says what it is. */
  addPart(path: string, content: Uint8Array | string, contentType: string) {
    this.put(path, content);
    const types = this.edit("[Content_Types].xml");
    if (!kids(types, "ct:Override").some(each => each.getAttribute("PartName") === `/${path}`)) add(types, "ct:Override", { PartName: `/${path}`, ContentType: contentType });
  }

  /** Puts a picture into the file. Answers where it is. */
  addPicture(folder: string, { data, mediaType }: Picture) {
    const ending = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" }[mediaType];
    if (!ending || ending === "webp") throw new Unreadable("Office takes pictures as PNG, JPEG or GIF.");
    const path = this.free(`${folder}/image`, ending);
    this.put(path, data);
    const types = this.edit("[Content_Types].xml");
    if (!kids(types, "ct:Default").some(each => each.getAttribute("Extension")?.toLowerCase() === ending)) {
      types.insertBefore(make(types, "ct:Default", { Extension: ending, ContentType: mediaType }), types.firstChild);
    }
    return path;
  }

  /** A name that no part has yet, such as `ppt/slides/slide7.xml`. */
  free(start: string, ending: string) {
    let count = 1;
    while (this.has(`${start}${count}.${ending}`)) count++;
    return `${start}${count}.${ending}`;
  }

  save(): Uint8Array {
    const core = "docProps/core.xml";
    const changed = this.has(core) && kid(this.root(core), "modified");
    if (changed) { this.edit(core); setText(changed, `${new Date().toISOString().slice(0, 19)}Z`); }
    for (const path of this.#changed) this.#parts.set(path, strToU8(write(this.#read.get(path)!)));
    this.#changed.clear();
    const packed = (path: string) => /\.(?:png|jpe?g|gif|zip|xlsx|mp4|m4a|mp3)$/iu.test(path) ? 0 : this.#parts.get(path)!.length > 2_000_000 ? 1 : 6;
    // Programs that look at the first file to see what this is find it where Office puts it.
    const names = this.names().sort((a, b) => Number(b === "[Content_Types].xml") - Number(a === "[Content_Types].xml"));
    return zipSync(Object.fromEntries(names.map(name => [name, [this.#parts.get(name)!, { level: packed(name) }] as const])));
  }
}

export type Picture = { data: Uint8Array; mediaType: string };

const relsOf = (path: string) => { const at = path.lastIndexOf("/") + 1; return `${path.slice(0, at)}_rels/${path.slice(at)}.rels`; };

function resolve(from: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const path = from.split("/").slice(0, -1);
  for (const step of target.split("/")) if (step === "..") path.pop(); else if (step !== ".") path.push(step);
  return path.join("/");
}

export function parse(text: string): Document { try { return parseXml(text); } catch { throw new Unreadable("A part of it is damaged."); } }
const write = (document: Document) => {
  const text = writeXml(document);
  return text.startsWith("<?xml") ? text : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${text}`;
};

function named(name: string): [space: string | undefined, local: string] {
  const [prefix, local] = name.split(":");
  return local === undefined ? [undefined, prefix!] : [spaces[prefix!], local];
}
const isElement = (node: Node): node is Element => node.nodeType === 1;
const is = (node: Element, [space, local]: ReturnType<typeof named>) => node.localName === local && (space === undefined || node.namespaceURI === space);

/** What stands directly in an element. A name without a prefix means that name in any space. */
export function kids(of: Element, name?: string): Element[] {
  const wanted = name && named(name), found: Element[] = [];
  for (let node = of.firstChild; node; node = node.nextSibling) if (isElement(node) && (!wanted || is(node, wanted))) found.push(node);
  return found;
}
export function kid(of: Element | undefined, ...path: string[]): Element | undefined {
  let at = of;
  for (const name of path) at = at && kids(at, name)[0];
  return at;
}
/** Everything of a name inside an element, however deep. */
export const all = (of: Element | Document, name: string): Element[] => { const [space, local] = named(name); return [...of.getElementsByTagNameNS(space ?? "*", local)]; };
export const isNamed = (node: Element, name: string) => is(node, named(name));

export type Attributes = Record<string, string | number | undefined>;

/** Makes an element for the file that `near` is in. It is not in the file until it is put somewhere. */
export function make(near: Element | Document, name: string, attributes: Attributes = {}, ...content: (Element | string | undefined | false)[]): Element {
  const document = near instanceof Document ? near : near.ownerDocument;
  const [space, local] = named(name);
  const root = document.documentElement!;
  // The file can have its own prefix for a space, or none.
  const prefix = root.namespaceURI === space ? root.prefix : root.lookupPrefix(space!) ?? name.split(":")[0]!;
  const made = document.createElementNS(space!, prefix ? `${prefix}:${local}` : local);
  setAll(made, attributes);
  for (const each of content) if (each) made.appendChild(typeof each === "string" ? document.createTextNode(each) : each);
  return made;
}
/** Makes an element and puts it at the end of another. */
export function add(to: Element, name: string, attributes?: Attributes, ...content: (Element | string | undefined | false)[]): Element {
  return insert(to, make(to, name, attributes, ...content));
}

/** Undefined takes an attribute away. */
export function setAll(of: Element, attributes: Attributes) {
  for (const [name, value] of Object.entries(attributes)) {
    const [space, local] = named(name);
    if (value === undefined) { if (space) of.removeAttributeNS(space, local); else of.removeAttribute(local); }
    else if (space) of.setAttributeNS(space, `${of.lookupPrefix(space) ?? name.split(":")[0]}:${local}`, String(value));
    else of.setAttribute(name, String(value));
  }
}
export function attribute(of: Element | undefined, name: string): string | undefined {
  if (!of) return;
  const [space, local] = named(name);
  return (space ? of.getAttributeNS(space, local) : of.getAttribute(local)) ?? undefined;
}

export function setText(of: Element, text: string) {
  while (of.firstChild) of.removeChild(of.firstChild);
  of.appendChild(of.ownerDocument!.createTextNode(text));
}
/** Puts an element before another one, or at the end. */
export const insert = (parent: Element | Document, child: Element, next?: Node | null): Element => parent.insertBefore(child, next ?? null);
export const drop = (each: Element | undefined) => { each?.parentNode?.removeChild(each); };

/** Puts a child where the schema wants it. Office calls a file damaged when the order is wrong. */
export function putIn(parent: Element, child: Element, order: string[]): Element {
  const place = (each: Element) => { const at = order.indexOf(each.localName!); return at < 0 ? order.length : at; };
  drop(kids(parent).find(each => each.localName === child.localName && each.namespaceURI === child.namespaceURI));
  return insert(parent, child, kids(parent).find(each => place(each) > place(child)));
}

export const escaped = (text: string) => text.replace(/[&<>"]/gu, each => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[each]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, "");
export const spaceOf = (prefix: string) => spaces[prefix]!;
/** `#4b3fd6`, as Office writes it. */
export function hex(color: string) {
  const [, short, long] = /^#?(?:([0-9a-f]{3})|([0-9a-f]{6}))$/iu.exec(color.trim()) ?? [];
  if (!short && !long) throw new Unreadable(`"${color}" is not a color. Write it as "#1f4e79".`);
  return (long ?? [...short!].map(each => each + each).join("")).toUpperCase();
}
