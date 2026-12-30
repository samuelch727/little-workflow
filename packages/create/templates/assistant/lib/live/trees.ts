import { combine, letterMatches, matches, mergeText } from "./sequences.ts";

// Joins what two people changed in the same Word document or deck. Both editors keep a file as trees whose nodes never
// change: an edit makes new ones along its way and shares the rest. Every node has an id that stays the same.

/** An element or a text. The two editors name some fields differently, and `fields` knows both. */
export type Node = { readonly id: string; readonly children?: readonly Node[]; readonly value?: string; readonly [field: string]: unknown };
type Attribute = { readonly value: string; readonly [field: string]: unknown };

const nameOf = (node: Node) => (node.localName ?? node.local) as string | undefined ?? "";
const attributesIn = (node: Node) => (node.attributes ?? node.attrs ?? []) as readonly Attribute[];
const attributeName = (each: Attribute) => `${(each.namespaceUri ?? each.ns) as string}|${(each.localName ?? each.local) as string}`;
const attributeOf = (node: Node, local: string) => attributesIn(node).find(each => (each.localName ?? each.local) === local)?.value;
const isText = (node: Node) => node.children === undefined;
const withAttributes = (node: Node, attributes: readonly Attribute[]): Node => ({ ...node, ["attributes" in node ? "attributes" : "attrs"]: attributes });

/** What is in a paragraph and holds letters itself: runs, and what stands around them. */
const inline = new Set(["r", "hyperlink", "ins", "del", "moveFrom", "moveTo", "smartTag"]);
const lettersIn = new Set(["t", "delText"]);
const isParagraph = (node: Node) => nameOf(node) === "p";
const isLook = (node: Node) => /Pr$/u.test(nameOf(node));

/** Of these there can be many beside each other. Anything else there is only once in its place, so its name says which it is. */
const many = new Set(["p", "r", "tr", "tc", "tbl", "sdt", "sp", "pic", "graphicFrame", "grpSp", "cxnSp", "contentPart", "AlternateContent", "gridCol", "gs", "hyperlink", "ins", "del", "bookmarkStart", "bookmarkEnd", "commentRangeStart", "commentRangeEnd", "br", "tab", "t", "drawing", "fld", "sectPr", "headerReference", "footerReference", "par", "seq", "ext"]);
/** What tells these apart, also when two people made one each. */
const keys: Record<string, string> = { style: "styleId", num: "numId", abstractNum: "abstractNumId", lvl: "ilvl", Relationship: "Id", Override: "PartName", Default: "Extension", sldId: "id", comment: "id", footnote: "id", endnote: "id", sldLayoutId: "id" };

const known = new WeakMap<Node, string>();
/** Everything in a node but the ids, so two that look the same have the same. */
export function contentOf(node: Node): string {
  let content = known.get(node);
  if (content === undefined) {
    content = isText(node) ? JSON.stringify(node.value)
      : `<${nameOf(node)}${attributesIn(node).filter(each => !/^rsid|^paraId$|^textId$/u.test((each.localName ?? each.local) as string)).map(each => ` ${attributeName(each)}=${JSON.stringify(each.value)}`).sort().join("")}>${node.children!.map(contentOf).join("")}</>`;
    known.set(node, content);
  }
  return content;
}

/** The same node with the same ids in it. */
export function equal(one: Node, other: Node): boolean {
  if (one === other) return true;
  if (one.id !== other.id || isText(one) !== isText(other)) return false;
  if (isText(one)) return one.value === other.value;
  const mine = attributesIn(one), theirs = attributesIn(other);
  return nameOf(one) === nameOf(other) && mine.length === theirs.length && one.children!.length === other.children!.length
    && mine.every((each, at) => each === theirs[at] || each.value === theirs[at]!.value && attributeName(each) === attributeName(theirs[at]!)) && one.children!.every((each, at) => equal(each, other.children![at]!));
}

const indexes = new WeakMap<Node, Map<string, Node>>();
/** Every node under `root` by its id. */
export function indexOf(root: Node) {
  let index = indexes.get(root);
  if (!index) {
    indexes.set(root, index = new Map());
    const walk = (node: Node) => { index!.set(node.id, node); node.children?.forEach(walk); };
    walk(root);
  }
  return index;
}

/** Makes ids for new nodes. Everybody who joins the same changes has to get the same ones. */
export type Fresh = () => string;

/** Both people's new nodes can have the same ids. Gives other ones to those of `mine`, and keeps which in `names`. */
function apart(base: Node, mine: Node, theirs: Node, fresh: Fresh, names?: Map<string, string>): Node {
  let old: Map<string, Node> | undefined, other: Map<string, Node> | undefined;
  const walk = (node: Node, before?: Node): Node => {
    if (node === before) return node;
    let id = node.id;
    if (!before) {
      old ??= indexOf(base); other ??= indexOf(theirs);
      const clash = other.get(id);
      if (clash && !old.has(id) && !equal(clash, node)) { id = fresh(); names?.set(node.id, id); }
    }
    if (isText(node)) return id === node.id ? node : { ...node, id };
    const was = before && !isText(before) ? new Map(before.children!.map(each => [each.id, each])) : undefined;
    let changed = id !== node.id;
    const children = node.children!.map(each => { const now = walk(each, was?.get(each.id)); if (now !== each) changed = true; return now; });
    return changed ? { ...node, id, children } : node;
  };
  return walk(mine, base.id === mine.id ? base : undefined);
}

/**
 * `next` with the ids of `base` wherever the two have the same thing. A file that was written and read again has ids that
 * mean nothing to the people who have it open.
 */
export function alignTrees(base: Node, next: Node, fresh: Fresh): Node {
  const old = indexOf(base), used = new Set<string>();
  const take = (node: Node) => { used.add(node.id); node.children?.forEach(take); return node; };
  const added = (node: Node): Node => {
    const id = old.has(node.id) || used.has(node.id) ? fresh() : node.id;
    used.add(id);
    return { ...node, id, ...node.children && { children: node.children.map(added) } };
  };
  const align = (base: Node, next: Node): Node => {
    if (contentOf(base) === contentOf(next)) return take(base);
    used.add(base.id);
    if (isText(base) || isText(next)) return { ...next, id: base.id };
    const [was, now] = [base.children!, next.children!], pairs = new Int32Array(now.length).fill(-1);
    const pair = (from: number, to: number, start: number, end: number, same: (one: Node, other: Node) => boolean) =>
      matches(was.slice(from, to), now.slice(start, end), same).forEach((place, at) => { if (place >= 0) pairs[start + place] = from + at; });
    pair(0, was.length, 0, now.length, (one, other) => contentOf(one) === contentOf(other));
    // Between the ones that stayed: the ones that look alike, and then whatever has the same name.
    for (const same of [alike, (one: Node, other: Node) => nameOf(one) === nameOf(other)]) {
      for (let start = 0, from = 0; start <= now.length; start++) {
        let end = start;
        while (end < now.length && pairs[end]! < 0) end++;
        const to = end === now.length ? was.length : pairs[end]!;
        if (end > start && to > from && (same === alike || end - start === to - from || !now.slice(start, end).some(isParagraph))) pair(from, to, start, end, same);
        start = end; from = to + 1;
      }
    }
    return { ...next, id: base.id, children: now.map((each, at) => { const place = pairs[at]!; return place < 0 ? added(each) : align(was[place]!, each); }) };
  };
  return nameOf(base) === nameOf(next) ? align(base, next) : added(next);
}
const textOf = (node: Node): string => isText(node) ? node.value ?? "" : isLook(node) ? "" : node.children!.map(textOf).join("");
/** Two texts of which at least half is the same. */
function alike(one: Node, other: Node) {
  if (nameOf(one) !== nameOf(other)) return false;
  const [a, b] = [textOf(one), textOf(other)], short = Math.min(a.length, b.length);
  if (a === b) return true;
  let start = 0, end = 0;
  while (start < short && a[start] === b[start]) start++;
  while (end < short - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return start + end > Math.max(a.length, b.length) / 2;
}

/** The same tree with other ids. `done` holds what is renamed already, because a tree shares most of its nodes with the next one. */
export function renamed(node: Node, names: ReadonlyMap<string, string>, done: WeakMap<Node, Node>): Node {
  let result = done.get(node);
  if (!result) {
    const id = names.get(node.id) ?? node.id, children = node.children?.map(each => renamed(each, names, done));
    result = id === node.id && (!children || children.every((each, at) => each === node.children![at])) ? node : { ...node, id, ...children && { children } };
    done.set(node, result);
  }
  return result;
}

/** What `mine` and `theirs` made of `base`, in one tree. Where both changed the very same thing, `mine` stays. */
export function mergeTrees(base: Node, mine: Node, theirs: Node, fresh: Fresh, names?: Map<string, string>): Node {
  mine = apart(base, mine, theirs, fresh, names);
  const join = (base: Node, mine: Node, theirs: Node): Node => {
    if (mine === theirs || equal(base, mine)) return theirs;
    if (equal(base, theirs) || equal(mine, theirs)) return mine;
    if (isText(base) || isText(mine) || isText(theirs)) return isText(base) && isText(mine) && isText(theirs) ? { ...mine, value: mergeText(base.value!, mine.value!, theirs.value!) } : mine;
    const whole = withAttributes(mine, combineAttributes(attributesIn(base), attributesIn(mine), attributesIn(theirs)));
    return { ...whole, children: isParagraph(mine) ? paragraph(base, mine, theirs) : ending(blocks(base, mine, theirs), theirs) };
  };

  type Nodes = readonly Node[];
  const list = (base: Nodes, mine: Nodes, theirs: Nodes) => {
    const [old, here, there] = [base, mine, theirs].map(nodes => new Map(nodes.map(each => [each.id, each]))) as [Map<string, Node>, Map<string, Node>, Map<string, Node>], seen = new Set<string>();
    return combine(base, mine, theirs, sameIn(base, mine, theirs), join)
      // One that was moved has what the other person changed in it meanwhile.
      .map(each => { const [was, ours, other] = [old.get(each.id), here.get(each.id), there.get(each.id)]; return was && ours && other && (each === ours || each === other) ? join(was, ours, other) : each; })
      .filter(({ id }) => !seen.has(id) && seen.add(id));
  };

  /** Paragraphs that were split, joined, added or removed are one long text to both, with a mark at the end of each. */
  const blocks = (base: Node, mine: Node, theirs: Node): Nodes => {
    const all = [base.children!, mine.children!, theirs.children!] as const;
    if (samePieces(all)) return list(...all);
    const same = sameIn(...all), inMine = matches(all[0], all[1], same), inTheirs = matches(all[0], all[2], same), result: Node[] = [];
    let from = [0, 0, 0];
    for (let at = 0; at <= all[0].length; at++) {
      const to = at === all[0].length ? all.map(({ length }) => length) : [at, inMine[at]!, inTheirs[at]!], stays = all[0][at];
      if (stays && (to[1]! < 0 || to[2]! < 0 || !equal(stays, all[1][to[1]!]!) || !equal(stays, all[2][to[2]!]!))) continue;
      const [b, m, t] = all.map((nodes, which) => nodes.slice(from[which], to[which])) as [Node[], Node[], Node[]], unchanged = (nodes: Node[]) => nodes.length === b.length && nodes.every((each, index) => equal(each, b[index]!));
      result.push(...unchanged(m) ? t : unchanged(t) ? m : samePieces([b, m, t]) ? list(b, m, t) : texts(b, m, t));
      if (stays) result.push(all[2][to[2]!]!);
      from = to.map(place => place + 1);
    }
    return result;
  };
  const texts = (base: Node[], mine: Node[], theirs: Node[]) => {
    const pieces = (nodes: Node[]) => nodes.flatMap((node): Piece[] => isParagraph(node) ? [...piecesOf(node), { key: "\n", leaf: node, path: [], ends: true }] : [{ key: `#${node.id}`, leaf: node, path: [], block: true }]);
    return paragraphs(letters(pieces(base), pieces(mine), pieces(theirs)), (mine.findLast(isParagraph) ?? theirs.findLast(isParagraph))!);
  };
  /** Text that stands in no paragraph any more gets one like `like`. */
  const paragraphs = (pieces: Piece[], like: Node) => {
    const result: Node[] = [];
    let inside: Piece[] = [];
    for (const piece of pieces) {
      if (piece.ends) { result.push(filled(piece.leaf, looksOf(piece.leaf), inside)); inside = []; }
      else if (!piece.block) inside.push(piece);
      else {
        // A table came between: what stands before it needs a paragraph of its own.
        if (inside.length) { result.push(filled({ ...like, id: fresh() }, looksOf(like), inside)); inside = []; }
        result.push(piece.leaf);
      }
    }
    const last = result.at(-1);
    if (inside.length && last && isParagraph(last)) result[result.length - 1] = filled(last, looksOf(last), [...piecesOf(last), ...inside]);
    else if (inside.length) result.push(filled(like, looksOf(like), inside));
    return result;
  };
  /** A box and a cell of a table need a paragraph, and in Word a cell has to end with one. */
  const ending = (children: Nodes, theirs: Node): Nodes => {
    const like = theirs.children!.findLast(isParagraph), name = nameOf(theirs);
    if (!like || !(name === "tc" ? !isParagraph(children.at(-1)!) : (name === "txBody" || name === "body") && !children.some(isParagraph))) return children;
    const at = name === "body" ? children.findIndex(isLook) : -1, empty = filled({ ...like, id: fresh() }, looksOf(like), []);
    return at < 0 ? [...children, empty] : children.toSpliced(at, 0, empty);
  };

  const looksOf = (node: Node) => node.children!.filter(isLook);
  const filled = (node: Node, looks: Nodes, pieces: Piece[]): Node => {
    const children = built(pieces, fresh), last = (each: Node) => nameOf(each).startsWith("end");
    const all = [...looks.filter(each => !last(each)), ...children, ...looks.filter(last)];
    return all.length === node.children!.length && all.every((each, at) => each === node.children![at]) ? node : { ...node, children: all };
  };
  const paragraph = (base: Node, mine: Node, theirs: Node): Nodes =>
    filled(mine, list(looksOf(base), looksOf(mine), looksOf(theirs)), letters(piecesOf(base), piecesOf(mine), piecesOf(theirs))).children!;
  const letters = (b: Piece[], m: Piece[], t: Piece[]) => {
    const keys = (pieces: Piece[]) => pieces.map(({ key }) => key), before = keys(b);
    return combine(b, m, t, (one, other) => one.key === other.key, (b, m, t) => {
      if (m.ends) return { ...m, leaf: { ...m.leaf, children: list(looksOf(b.leaf), looksOf(m.leaf), looksOf(t.leaf)) } };
      const leaf = b.leaf === m.leaf && b.leaf === t.leaf || lettersIn.has(nameOf(m.leaf)) ? m.leaf : join(b.leaf, m.leaf, t.leaf);
      if (lookOf(m.path) === lookOf(b.path)) return { ...t, leaf: lettersIn.has(nameOf(leaf)) ? t.leaf : leaf };
      if (lookOf(t.path) === lookOf(b.path) || lookOf(t.path) === lookOf(m.path)) return { ...m, leaf };
      return { ...m, leaf, path: bothLooks(b.path, m.path, t.path) };
    }, letterMatches(before, keys(m)), letterMatches(before, keys(t)));
  };

  const pairs = new Map<Node, Map<Node, Node>>();
  /** I made a word bold and the other person made it red. */
  const bothLooks = (base: Node[], mine: Node[], theirs: Node[]) => {
    if (base.length !== mine.length || base.length !== theirs.length) return mine;
    return mine.map((each, at) => {
      let joined = pairs.get(each)?.get(theirs[at]!);
      if (!joined) {
        joined = { ...each, children: list(looksOf(base[at]!), looksOf(each), looksOf(theirs[at]!)) };
        pairs.set(each, (pairs.get(each) ?? new Map<Node, Node>()).set(theirs[at]!, joined));
      }
      return joined;
    });
  };
  return once(join(base, mine, theirs), fresh);
}

/** Gives a second node with the same id another one. A text that was in two places can come to that. */
function once(root: Node, fresh: Fresh): Node {
  const seen = new Set<string>();
  const walk = (node: Node): Node => {
    const id = seen.has(node.id) ? fresh() : node.id;
    seen.add(id);
    let changed = id !== node.id;
    const children = node.children?.map(each => { const now = walk(each); if (now !== each) changed = true; return now; });
    return changed ? { ...node, id, ...children && { children } } : node;
  };
  return walk(root);
}
/** Whether the three have the same paragraphs, whatever is in them and in whatever order. */
function samePieces([base, mine, theirs]: readonly (readonly Node[])[]) {
  const ids = (nodes: readonly Node[]) => nodes.filter(isParagraph).map(({ id }) => id).sort().join();
  const before = ids(base!);
  return before === ids(mine!) && before === ids(theirs!);
}

function combineAttributes(base: readonly Attribute[], mine: readonly Attribute[], theirs: readonly Attribute[]) {
  const was = new Map(base.map(each => [attributeName(each), each.value])), other = new Map(theirs.map(each => [attributeName(each), each]));
  const kept = mine.flatMap(each => {
    const name = attributeName(each), theirOne = other.get(name);
    if (each.value !== was.get(name)) return [each];
    return theirOne ? [theirOne] : [];
  });
  const have = new Set(mine.map(attributeName));
  return [...kept, ...theirs.filter(each => { const name = attributeName(each); return !have.has(name) && each.value !== was.get(name); })];
}

/** Which children of the three are the same one. */
function sameIn(...lists: (readonly Node[])[]) {
  const often = new Set<string>();
  for (const nodes of lists) {
    const names = new Set<string>();
    for (const each of nodes) { const name = nameOf(each); if (names.has(name)) often.add(name); names.add(name); }
  }
  const key = (node: Node) => {
    const name = nameOf(node), by = keys[name];
    if (isText(node)) return "text";
    if (by) return `${name}:${attributeOf(node, by) ?? node.id}`;
    return many.has(name) || often.has(name) ? undefined : name;
  };
  return (one: Node, other: Node) => one.id === other.id && nameOf(one) === nameOf(other) || key(one) !== undefined && key(one) === key(other);
}

/**
 * One letter of a paragraph, or something that is no letter, such as a picture. `path` is what it stands in, a run for
 * example. `ends` is where a paragraph ends, and `leaf` is then the paragraph. `block` is a table beside the paragraphs.
 */
type Piece = { key: string; letter?: string; leaf: Node; path: Node[]; ends?: boolean; block?: boolean };

function piecesOf(paragraph: Node): Piece[] {
  const pieces: Piece[] = [];
  const walk = (node: Node, path: Node[]) => {
    for (const each of node.children!) {
      if (isLook(each)) continue;
      if (lettersIn.has(nameOf(each))) { for (const letter of each.children!.map(({ value }) => value ?? "").join("")) pieces.push({ key: letter, letter, leaf: each, path }); }
      else if (inline.has(nameOf(each))) {
        const inside = [...path, each], had = pieces.length;
        walk(each, inside);
        // An empty one holds a place all the same.
        if (pieces.length === had) pieces.push({ key: `#${each.id}`, leaf: each, path });
      } else pieces.push({ key: `#${each.id}`, leaf: each, path });
    }
  };
  walk(paragraph, []);
  return pieces;
}
const lookOf = (path: Node[]) => path.map(lookOfOne).join("/");
const looked = new WeakMap<Node, string>();
function lookOfOne(node: Node) {
  let look = looked.get(node);
  if (look === undefined) looked.set(node, look = contentOf({ ...node, children: node.children!.filter(isLook) }));
  return look;
}

/** Puts the pieces into runs again. A run that stayed as it was is the same node. */
function built(pieces: Piece[], fresh: Fresh): Node[] {
  const used = new Set<string>();
  const another = (node: Node): Node => { const id = used.has(node.id) ? fresh() : node.id; used.add(id); return id === node.id ? node : { ...node, id }; };
  const group = (pieces: Piece[], depth: number): Node[] => {
    const result: Node[] = [];
    for (let at = 0; at < pieces.length;) {
      const first = pieces[at]!, within = first.path[depth];
      let end = at + 1;
      if (within) {
        while (end < pieces.length && pieces[end]!.path[depth]?.id === within.id && lookOfOne(pieces[end]!.path[depth]!) === lookOfOne(within)) end++;
        const inside = group(pieces.slice(at, end), depth + 1), node = another(within), again = node !== within;
        const children = [...within.children!.filter(isLook).map(each => again ? copy(each, fresh) : each), ...inside];
        result.push(!again && children.length === within.children!.length && children.every((each, index) => each === within.children![index]) ? within : { ...node, children });
      } else if (first.letter === undefined) result.push(another(first.leaf));
      else {
        while (end < pieces.length && !pieces[end]!.path[depth] && pieces[end]!.letter !== undefined && nameOf(pieces[end]!.leaf) === nameOf(first.leaf)) end++;
        result.push(textIn(another(first.leaf), pieces.slice(at, end).map(({ letter }) => letter).join(""), first.leaf, fresh));
      }
      at = end;
    }
    return result;
  };
  return group(pieces, 0);
}

function textIn(element: Node, value: string, was: Node, fresh: Fresh): Node {
  const [text] = was.children!;
  if (element === was && was.children!.length === 1 && text!.value === value) return was;
  const node: Node = { ...element, children: [{ ...text!, id: element === was ? text!.id : fresh(), value }] };
  // Word leaves out a space at the edge of a text that doesn't say so.
  const space = "attributes" in node && value !== value.trim() && !attributeOf(node, "space");
  return space ? withAttributes(node, [...attributesIn(node), { kind: "xmlSpace", namespaceUri: "http://www.w3.org/XML/1998/namespace", localName: "space", prefix: "xml", value: "preserve" }]) : node;
}
const copy = (node: Node, fresh: Fresh): Node => ({ ...node, id: fresh(), ...node.children && { children: node.children.map(each => copy(each, fresh)) } });

// What goes from one person to the others is only the difference.

/** `[from, to]` stands for children that stayed, by their places before. `{ in }` changes one that was there. */
export type Difference = { id: string; attributes?: readonly Attribute[]; value?: string; children?: (readonly [number, number] | Difference | { new: Node })[] };

export function differenceOf(before: Node, after: Node): Difference | undefined {
  if (before === after || equal(before, after)) return;
  if (isText(after)) return { id: after.id, value: after.value! };
  const was = attributesIn(before), now = attributesIn(after), difference: Difference = { id: after.id };
  if (was !== now && (was.length !== now.length || was.some((each, at) => each.value !== now[at]!.value || attributeName(each) !== attributeName(now[at]!)))) difference.attributes = now;
  const places = new Map(before.children!.map((each, at) => [each.id, at])), children: NonNullable<Difference["children"]> = [];
  for (const each of after.children!) {
    const at = places.get(each.id), old = at === undefined ? undefined : before.children![at]!, last = children.at(-1);
    if (!old || isText(old) !== isText(each) || nameOf(old) !== nameOf(each)) { children.push({ new: each }); continue; }
    const inside = differenceOf(old, each);
    if (inside) children.push(inside);
    else if (Array.isArray(last) && last[1] === at) children[children.length - 1] = [last[0] as number, at! + 1];
    else children.push([at!, at! + 1]);
  }
  const [only] = children;
  if (!(children.length === 1 && Array.isArray(only) && only[0] === 0 && only[1] === before.children!.length)) difference.children = children;
  return difference;
}

export function changedBy(before: Node, { attributes, value, children }: Difference): Node {
  if (isText(before)) return { ...before, value: String(value ?? "") };
  const node = attributes ? withAttributes(before, attributes) : before;
  if (!children) return node;
  const old = new Map(before.children!.map(each => [each.id, each]));
  return { ...node, children: children.flatMap(each => {
    if (Array.isArray(each)) return before.children!.slice(each[0] as number, each[1] as number);
    if ("new" in each) return [each.new];
    const was = old.get((each as Difference).id);
    if (!was) throw new Error("This change is about something that is not there.");
    return [changedBy(was, each as Difference)];
  }) };
}
