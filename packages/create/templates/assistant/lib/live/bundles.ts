import { alignTrees, changedBy, differenceOf, equal, mergeTrees, renamed, type Difference, type Fresh, type Node } from "./trees.ts";
import type { Names } from "./kinds.ts";

// A Word file and a deck are packages of parts: XML, and other files such as pictures. This joins two people's packages.

export type Bundle = {
  trees: ReadonlyMap<string, Node>;
  files: ReadonlyMap<string, Uint8Array>;
};
/** What goes from one person to the others. `null` is a part that is gone. */
export type BundleDifference = { trees: Record<string, Difference | { new: Node } | null>; files: Record<string, string | null> };

export function mergeBundles(base: Bundle, mine: Bundle, theirs: Bundle, version: string, names?: Names): Bundle {
  mine = ownNames(base, mine, theirs);
  const joined = <Part>(base: ReadonlyMap<string, Part>, mine: ReadonlyMap<string, Part>, theirs: ReadonlyMap<string, Part>, same: (one: Part, other: Part) => boolean, both: (name: string, base: Part, mine: Part, theirs: Part) => Part) => {
    const result = new Map<string, Part>();
    for (const name of new Set([...theirs.keys(), ...mine.keys()])) {
      const [was, here, there] = [base.get(name), mine.get(name), theirs.get(name)];
      const part = !here ? was ? undefined : there : !there ? was ? undefined : here : !was || same(was, here) ? there : same(was, there) ? here : both(name, was, here, there);
      if (part) result.set(name, part);
    }
    return result;
  };
  return {
    trees: joined(base.trees, mine.trees, theirs.trees, equal, (name, base, mine, theirs) => {
      let made = 0;
      const fresh: Fresh = () => `${name.startsWith("/word/") ? `${name}#` : ""}v${version}.${made++}`;
      const others = new Map<string, string>(), tree = mergeTrees(base, mine, theirs, fresh, others);
      if (others.size) names?.set(name, others);
      return tree;
    }),
    files: joined(base.files, mine.files, theirs.files, sameBytes, (_name, _base, mine) => mine),
  };
}

const sameBytes = (one: Uint8Array, other: Uint8Array) => one === other || one.length === other.length && one.every((byte, at) => byte === other[at]);

const links = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
type Attribute = { value: string; localName?: string; local?: string; namespaceUri?: string; ns?: string };
const attributesOf = (node: Node) => (node.attributes ?? node.attrs ?? []) as Attribute[];
const valueOf = (node: Node, name: string) => attributesOf(node).find(each => (each.localName ?? each.local) === name)?.value ?? "";
const withValue = (node: Node, change: (each: Attribute) => string | undefined): Node => {
  const attributes = attributesOf(node), changed = attributes.map(each => { const value = change(each); return value === undefined || value === each.value ? each : { ...each, value }; });
  return changed.some((each, at) => each !== attributes[at]) ? { ...node, ["attributes" in node ? "attributes" : "attrs"]: changed } : node;
};
const mapped = (node: Node, change: (node: Node) => Node): Node => {
  const children = node.children?.map(each => mapped(each, change));
  return change(children && children.some((each, at) => each !== node.children![at]) ? { ...node, children } : node);
};

/** Two people who both add a picture both call it image2.png and rId12. This gives other names to those of `mine`. */
function ownNames(base: Bundle, mine: Bundle, theirs: Bundle): Bundle {
  const trees = new Map(mine.trees), files = new Map(mine.files), renamed = new Map<string, string>();
  const isNew = (name: string) => !base.trees.has(name) && !base.files.has(name);
  for (const [name, part] of [...mine.trees, ...mine.files] as [string, Node | Uint8Array][]) {
    if (!isNew(name) || name.includes("/_rels/")) continue;
    const other = theirs.trees.get(name) ?? theirs.files.get(name);
    if (!other || (part instanceof Uint8Array ? other instanceof Uint8Array && sameBytes(part, other) : !(other instanceof Uint8Array) && equal(part, other))) continue;
    let to = name;
    for (let number = 1; mine.trees.has(to) || mine.files.has(to) || theirs.trees.has(to) || theirs.files.has(to); number++) to = name.replace(/(\.[^./]+)?$/u, `-${number}$1`);
    renamed.set(name, to);
    for (const parts of [trees, files] as Map<string, unknown>[]) {
      if (parts.has(name)) { parts.set(to, parts.get(name)); parts.delete(name); }
      const own = relationsOf(name);
      if (parts.has(own)) { parts.set(relationsOf(to), parts.get(own)); parts.delete(own); }
    }
  }
  const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  for (const [name, root] of [...trees]) {
    if (!name.endsWith(".rels")) continue;
    const old = base.trees.get(name), other = theirs.trees.get(name);
    if (root === old) continue;
    const was = new Set(old?.children?.map(each => valueOf(each, "Id"))), theirNew = new Map(other?.children?.map(each => [valueOf(each, "Id"), each])), ids = new Map<string, string>();
    const children = root.children!.map(each => {
      const id = valueOf(each, "Id"), target = valueOf(each, "Target");
      if (was.has(id)) return each;
      const moved = [...renamed].find(([from]) => last(from) === last(target))?.[1], clash = theirNew.get(id);
      const now = withValue(each, ({ value, localName, local }) => (localName ?? local) === "Target" && moved ? value.slice(0, value.length - last(value).length) + last(moved) : undefined);
      if (!clash || valueOf(clash, "Target") === valueOf(now, "Target") && valueOf(clash, "Type") === valueOf(now, "Type")) return now;
      let to = id;
      for (let number = 1; was.has(to) || theirNew.has(to) || root.children!.some(each => valueOf(each, "Id") === to); number++) to = `${id}n${number}`;
      ids.set(id, to);
      return withValue(now, each => (each.localName ?? each.local) === "Id" ? to : undefined);
    });
    trees.set(name, { ...root, children });
    const owner = ownerOf(name), tree = trees.get(owner);
    if (ids.size && tree) trees.set(owner, mapped(tree, node => withValue(node, each => (each.namespaceUri ?? each.ns) === links ? ids.get(each.value) : undefined)));
  }
  const types = trees.get(contentTypes);
  if (renamed.size && types) trees.set(contentTypes, mapped(types, node => withValue(node, each => (each.localName ?? each.local) === "PartName" ? renamed.get(each.value) : undefined)));
  return { trees, files };
}
export const contentTypes = "/[Content_Types].xml";
/** Where a part's links to others are, and back. */
const relationsOf = (part: string) => part.replace(/([^/]*)$/u, "_rels/$1.rels");
export const ownerOf = (relations: string) => relations.replace(/_rels\/([^/]*)\.rels$/u, "$1") || "/";

/** `next` with the ids of `base`, so only what differs counts as changed. */
export function alignBundles(base: Bundle, next: Bundle, version: string): Bundle {
  const trees = new Map<string, Node>(), files = new Map<string, Uint8Array>();
  for (const [name, root] of next.trees) {
    const was = base.trees.get(name);
    let made = 0;
    trees.set(name, was ? alignTrees(was, root, () => `${name.startsWith("/word/") ? `${name}#` : ""}v${version}.${made++}`) : root);
  }
  for (const [name, bytes] of next.files) { const was = base.files.get(name); files.set(name, was && sameBytes(was, bytes) ? was : bytes); }
  return { trees, files };
}

/** The same packages with the ids that a merge gave to nodes of theirs. */
export function renamedBundles(bundles: Bundle[], names: Names): Bundle[] {
  const done = new Map([...names.keys()].map(name => [name, new WeakMap<Node, Node>()]));
  return bundles.map(bundle => {
    const trees = new Map(bundle.trees);
    for (const [name, others] of names) { const tree = trees.get(name); if (tree) trees.set(name, renamed(tree, others, done.get(name)!)); }
    return [...trees].every(([name, tree]) => tree === bundle.trees.get(name)) ? bundle : { trees, files: bundle.files };
  });
}

export function bundleDifference(before: Bundle, after: Bundle): BundleDifference | undefined {
  const difference: BundleDifference = { trees: {}, files: {} };
  for (const [name, root] of after.trees) {
    const was = before.trees.get(name), changed = was ? differenceOf(was, root) : { new: root };
    if (changed) difference.trees[name] = changed;
  }
  for (const [name, bytes] of after.files) { const was = before.files.get(name); if (!was || !sameBytes(was, bytes)) difference.files[name] = toBase64(bytes); }
  for (const name of before.trees.keys()) if (!after.trees.has(name)) difference.trees[name] = null;
  for (const name of before.files.keys()) if (!after.files.has(name)) difference.files[name] = null;
  return Object.keys(difference.trees).length + Object.keys(difference.files).length ? difference : undefined;
}

export function changedBundle(before: Bundle, { trees: changedTrees, files: changedFiles }: BundleDifference): Bundle {
  const trees = new Map(before.trees), files = new Map(before.files);
  for (const [name, change] of Object.entries(changedTrees)) {
    if (!change) trees.delete(name);
    else if ("new" in change && !("id" in change)) trees.set(name, change.new);
    else {
      const was = trees.get(name);
      if (!was) throw new Error("This change is about a part that is not there.");
      trees.set(name, changedBy(was, change as Difference));
    }
  }
  for (const [name, bytes] of Object.entries(changedFiles)) { if (bytes === null) files.delete(name); else files.set(name, fromBase64(bytes)); }
  return { trees, files };
}

export function toBase64(bytes: Uint8Array) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), letter => letter.charCodeAt(0));
