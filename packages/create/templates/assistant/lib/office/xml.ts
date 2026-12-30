// XML as Office writes it, read into a tree and written again. A sheet can have a million elements, and the libraries
// for this take several seconds for that. This one has only what `package.ts` needs, with the names that browsers use.

const xmlSpace = "http://www.w3.org/XML/1998/namespace";

export class Node {
  /** 1 is an element, 3 a text, 8 something that is only kept, and 9 the document. */
  readonly nodeType: number;
  parentNode: Element | Document | null = null;
  nextSibling: Node | null = null;
  previousSibling: Node | null = null;
  constructor(nodeType: number) { this.nodeType = nodeType; }
  get textContent(): string { return ""; }
}

/** A text, or as `kept` a comment or a note to a program, as it stood there. */
export class Text extends Node {
  readonly data: string;
  constructor(data: string, kept = false) { super(kept ? 8 : 3); this.data = data; }
  override get textContent() { return this.nodeType === 3 ? this.data : ""; }
}

class Parent extends Node {
  firstChild: Node | null = null;
  lastChild: Node | null = null;

  override get textContent() {
    let text = "";
    for (let node = this.firstChild; node; node = node.nextSibling) text += node.textContent;
    return text;
  }
  appendChild<Kind extends Node>(child: Kind): Kind { return this.insertBefore(child, null); }
  insertBefore<Kind extends Node>(child: Kind, next: Node | null): Kind {
    if (next === child) return child;
    (child.parentNode as Parent | null)?.removeChild(child);
    const before = next ? next.previousSibling : this.lastChild;
    child.parentNode = this as unknown as Element;
    child.previousSibling = before;
    child.nextSibling = next;
    if (before) before.nextSibling = child; else this.firstChild = child;
    if (next) next.previousSibling = child; else this.lastChild = child;
    return child;
  }
  removeChild<Kind extends Node>(child: Kind): Kind {
    const { previousSibling: before, nextSibling: next } = child;
    if (before) before.nextSibling = next; else this.firstChild = next;
    if (next) next.previousSibling = before; else this.lastChild = before;
    child.parentNode = child.previousSibling = child.nextSibling = null;
    return child;
  }
  /** `*` is any space. */
  getElementsByTagNameNS(space: string, local: string): Element[] {
    const found: Element[] = [];
    const look = (parent: Parent) => {
      for (let node = parent.firstChild; node; node = node.nextSibling) if (node.nodeType === 1) {
        const element = node as Element;
        if (element.localName === local && (space === "*" || element.namespaceURI === space)) found.push(element);
        if (element.firstChild) look(element);
      }
    };
    look(this);
    return found;
  }
}

export class Document extends Parent {
  constructor() { super(9); }
  get documentElement(): Element | null {
    for (let node = this.firstChild; node; node = node.nextSibling) if (node instanceof Element) return node;
    return null;
  }
  createElementNS(space: string, name: string) { return new Element(this, name, space); }
  createTextNode(data: string) { return new Text(data); }
  /** A copy for this document. */
  importNode<Kind extends Node>(node: Kind, _deep: true): Kind { return copied(node, this); }
}

export class Element extends Parent {
  readonly ownerDocument: Document;
  readonly nodeName: string;
  readonly localName: string;
  readonly prefix: string | null;
  readonly namespaceURI: string | null;
  /** The name, the value and the space of each attribute, one after the other. */
  readonly held: (string | null)[];

  constructor(of: Document, name: string, space: string | null, held: (string | null)[] = []) {
    super(1);
    const at = name.indexOf(":");
    this.ownerDocument = of;
    this.nodeName = name;
    this.prefix = at < 0 ? null : name.slice(0, at);
    this.localName = at < 0 ? name : name.slice(at + 1);
    this.namespaceURI = space;
    this.held = held;
  }

  get attributes() { return Array.from({ length: this.held.length / 3 }, (_, at) => ({ name: this.held[at * 3]!, value: this.held[at * 3 + 1]! })); }
  #place(name: string) { for (let at = 0; at < this.held.length; at += 3) if (this.held[at] === name) return at; return -1; }
  #placeIn(space: string, local: string) { for (let at = 0; at < this.held.length; at += 3) if (this.held[at + 2] === space && this.held[at]!.slice(this.held[at]!.indexOf(":") + 1) === local) return at; return -1; }
  getAttribute(name: string) { const at = this.#place(name); return at < 0 ? null : this.held[at + 1]!; }
  getAttributeNS(space: string, local: string) { const at = this.#placeIn(space, local); return at < 0 ? null : this.held[at + 1]!; }
  hasAttribute(name: string) { return this.#place(name) >= 0; }
  setAttribute(name: string, value: string) {
    const at = this.#place(name);
    if (at < 0) this.held.push(name, value, null); else this.held[at + 1] = value;
  }
  setAttributeNS(space: string, name: string, value: string) {
    const at = this.#placeIn(space, name.slice(name.indexOf(":") + 1));
    if (at < 0) this.held.push(name, value, space); else this.held[at + 1] = value;
  }
  removeAttribute(name: string) { const at = this.#place(name); if (at >= 0) this.held.splice(at, 3); }
  removeAttributeNS(space: string, local: string) { const at = this.#placeIn(space, local); if (at >= 0) this.held.splice(at, 3); }
  /** What the file calls a space here. */
  lookupPrefix(space: string): string | null {
    for (let node: Node | null = this; node instanceof Element; node = node.parentNode) {
      if (node.namespaceURI === space && node.prefix) return node.prefix;
      for (let at = 0; at < node.held.length; at += 3) if (node.held[at + 1] === space && node.held[at]!.startsWith("xmlns:")) return node.held[at]!.slice(6);
    }
    return null;
  }
  cloneNode(_deep: true): Element { return copied(this, this.ownerDocument); }
}

function copied<Kind extends Node>(node: Kind, into: Document): Kind {
  if (!(node instanceof Element)) return new Text((node as unknown as Text).data, node.nodeType === 8) as Node as Kind;
  const copy = new Element(into, node.nodeName, node.namespaceURI, [...node.held]);
  for (let child = node.firstChild; child; child = child.nextSibling) copy.appendChild(copied(child, into));
  return copy as Node as Kind;
}

type Spaces = ReadonlyMap<string, string>;
const always: Spaces = new Map([["xml", xmlSpace]]);
const isBlank = (code: number) => code === 32 || code === 10 || code === 13 || code === 9;

/** Throws when the text isn't XML. */
export function parseXml(text: string): Document {
  const document = new Document(), open: { element: Element; spaces: Spaces }[] = [], names = new Map<string, string>();
  const damaged = (): never => { throw new Error("This is not XML."); };
  // One text for each name. Every cell of a sheet has the same ones.
  const known = (name: string) => names.get(name) ?? (names.set(name, name), name);
  let within: Document | Element = document, spaces = always, at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const until = (end: string) => { const found = text.indexOf(end, at); return found < 0 ? damaged() : found; };
  while (at < text.length) {
    if (text.charCodeAt(at) !== 60) {
      const next = text.indexOf("<", at), end = next < 0 ? text.length : next, data = plain(text.slice(at, end));
      at = end;
      if (within !== document) within.appendChild(new Text(data)); else if (data.trim()) damaged();
      continue;
    }
    const kind = text.charCodeAt(at + 1);
    if (kind === 47) {
      const end = until(">"), top = open.pop();
      if (!top || text.slice(at + 2, end).trimEnd() !== top.element.nodeName) damaged();
      at = end + 1;
      within = open.at(-1)?.element ?? document;
      spaces = open.at(-1)?.spaces ?? always;
      continue;
    }
    if (kind === 33 || kind === 63) {
      if (text.startsWith("<![CDATA[", at)) {
        const end = until("]]>");
        if (within === document) damaged();
        within.appendChild(new Text(text.slice(at + 9, end)));
        at = end + 3;
        continue;
      }
      // What a file could load from elsewhere has no place in an Office file.
      if (kind === 33 && !text.startsWith("<!--", at)) damaged();
      const end = kind === 63 ? until("?>") + 2 : until("-->") + 3;
      within.appendChild(new Text(text.slice(at, end), true));
      at = end;
      continue;
    }
    let start = ++at, code = text.charCodeAt(at);
    while (!isBlank(code) && code !== 62 && code !== 47) { if (code !== code || code === 60) damaged(); code = text.charCodeAt(++at); }
    const name = known(text.slice(start, at)), held: (string | null)[] = [];
    if (!name) damaged();
    let here = spaces, hasPrefix = false;
    for (;;) {
      while (isBlank(code)) code = text.charCodeAt(++at);
      if (code === 62 || code === 47) break;
      start = at;
      while (code !== 61 && !isBlank(code)) { if (code !== code || code === 62 || code === 60) damaged(); code = text.charCodeAt(++at); }
      const attribute = known(text.slice(start, at));
      while (isBlank(code)) code = text.charCodeAt(++at);
      if (code !== 61) damaged();
      do code = text.charCodeAt(++at); while (isBlank(code));
      if (code !== 34 && code !== 39) damaged();
      const end = text.indexOf(code === 34 ? '"' : "'", at + 1);
      if (end < 0) damaged();
      const value = plain(text.slice(at + 1, end), true);
      held.push(attribute, value, null);
      if (attribute.includes(":")) hasPrefix = true;
      if (attribute.startsWith("xmlns") && (attribute.length === 5 || attribute.charCodeAt(5) === 58)) {
        if (here === spaces) here = new Map(spaces);
        (here as Map<string, string>).set(attribute.slice(6), value);
      }
      code = text.charCodeAt(at = end + 1);
    }
    if (hasPrefix) for (let each = 0; each < held.length; each += 3) {
      const colon = held[each]!.indexOf(":");
      if (colon > 0 && !held[each]!.startsWith("xmlns:")) held[each + 2] = here.get(held[each]!.slice(0, colon)) ?? damaged();
    }
    const colon = name.indexOf(":"), space = here.get(colon < 0 ? "" : name.slice(0, colon));
    if (colon >= 0 && space === undefined || within === document && document.documentElement) damaged();
    const element: Element = new Element(document, name, space || null, held);
    within.appendChild(element);
    if (code === 47) { if (text.charCodeAt(at + 1) !== 62) damaged(); at += 2; } else { at++; open.push({ element, spaces: here }); within = element; spaces = here; }
  }
  if (open.length || !document.documentElement) damaged();
  return document;
}

const signs: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function plain(text: string, isValue = false) {
  if (text.includes("\r")) text = text.replace(/\r\n?/gu, "\n");
  if (isValue && /[\n\t]/u.test(text)) text = text.replace(/[\n\t]/gu, " ");
  return text.includes("&") ? text.replace(/&(?:#(?:x([0-9a-f]+)|(\d+))|(\w+));|&/giu, (_, hex?: string, number?: string, name?: string) => {
    const sign = hex ? String.fromCodePoint(parseInt(hex, 16)) : number ? String.fromCodePoint(Number(number)) : signs[name ?? ""];
    if (sign === undefined) throw new Error("This is not XML.");
    return sign;
  }) : text;
}

const inText = (text: string) => /[&<>\r]/u.test(text) ? text.replace(/[&<>\r]/gu, each => each === "&" ? "&amp;" : each === "<" ? "&lt;" : each === ">" ? "&gt;" : "&#xD;") : text;
const inValue = (text: string) => /[&<>"\r\n\t]/u.test(text) ? text.replace(/[&<>"\r\n\t]/gu, each => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\r": "&#xD;", "\n": "&#xA;", "\t": "&#x9;" })[each]!) : text;

export function writeXml(document: Document): string {
  const parts: string[] = [];
  const write = (node: Node, spaces: Spaces) => {
    if (!(node instanceof Element)) { parts.push(node.nodeType === 3 ? inText((node as Text).data) : (node as Text).data); return; }
    const { held, nodeName, prefix, namespaceURI } = node;
    let here = spaces, attributes = "";
    const declare = (name: string, space: string) => { if (here === spaces) here = new Map(spaces); (here as Map<string, string>).set(name, space); };
    for (let at = 0; at < held.length; at += 3) {
      const name = held[at]!, value = held[at + 1]!;
      if (name.startsWith("xmlns") && (name.length === 5 || name.charCodeAt(5) === 58)) declare(name.slice(6), value);
      attributes += ` ${name}="${inValue(value)}"`;
    }
    // Something that came from another file brings the names along that aren't known here.
    if ((here.get(prefix ?? "") ?? "") !== (namespaceURI ?? "")) {
      attributes = attributes.replace(` xmlns${prefix ? `:${prefix}` : ""}="${inValue(here.get(prefix ?? "") ?? "")}"`, "") + ` xmlns${prefix ? `:${prefix}` : ""}="${inValue(namespaceURI ?? "")}"`;
      declare(prefix ?? "", namespaceURI ?? "");
    }
    for (let at = 0; at < held.length; at += 3) if (held[at + 2]) {
      const name = held[at]!, short = name.slice(0, name.indexOf(":"));
      if (here.get(short) === held[at + 2]) continue;
      attributes += ` xmlns:${short}="${inValue(held[at + 2]!)}"`;
      declare(short, held[at + 2]!);
    }
    if (!node.firstChild) { parts.push(`<${nodeName}${attributes}/>`); return; }
    parts.push(`<${nodeName}${attributes}>`);
    for (let child: Node | null = node.firstChild; child; child = child.nextSibling) write(child, here);
    parts.push(`</${nodeName}>`);
  };
  for (let node = document.firstChild; node; node = node.nextSibling) { write(node, always); if (node.nodeType === 8) parts.push("\n"); }
  return parts.join("");
}
