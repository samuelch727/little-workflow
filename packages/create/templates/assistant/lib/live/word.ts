import { normalizeParagraphIdentity, readOoxmlPackage, readOoxmlPart, serializeOoxmlPart, writeOoxmlPackage, type OoxmlPackage, type OoxmlPart, type RelationshipRecord } from "@docx-editor.dev/core/store";
import { Unreadable } from "../office/unreadable.ts";
import { alignBundles, bundleDifference, changedBundle, contentTypes, mergeBundles, renamedBundles, ownerOf, type Bundle, type BundleDifference } from "./bundles.ts";
import type { Names } from "./kinds.ts";
import type { Node } from "./trees.ts";

// A Word document that several people have open, in the form that the Word editor keeps it in.

export type WordState = OoxmlPackage;

export function readWordFile(bytes: Uint8Array): WordState {
  const read = readOoxmlPackage(bytes);
  if (!read.ok) throw new Unreadable("This Word file can't be opened.");
  // The editor finds a cursor by the id of its paragraph. Word writes these ids, many other programs don't.
  const parts = new Map([...read.package.parts].map(([name, part]) => [name, writing.test(name) ? normalizeParagraphIdentity(part) : part]));
  return Object.freeze({ ...read.package, parts });
}
const writing = /^\/word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/u;
export const writeWordFile = (state: WordState) => writeOoxmlPackage(state);

const bundles = new WeakMap<WordState, Bundle>();
function bundleOf(state: WordState): Bundle {
  let bundle = bundles.get(state);
  if (!bundle) {
    const trees = new Map([...state.parts].map(([name, part]) => [name, part.root as unknown as Node])), files = new Map([...state.partBytes].filter(([name]) => !trees.has(name) && name !== contentTypes));
    trees.set(contentTypes, typesTree(state.partBytes.get(contentTypes)!));
    bundles.set(state, bundle = { trees, files });
  }
  return bundle;
}
const typeTrees = new WeakMap<Uint8Array, Node>();
function typesTree(bytes: Uint8Array) {
  let tree = typeTrees.get(bytes);
  if (!tree) {
    const read = readOoxmlPart(new TextDecoder().decode(bytes), { name: contentTypes, contentType: "application/xml" });
    if (!read.ok) throw new Unreadable("This Word file can't be opened.");
    typeTrees.set(bytes, tree = read.part.root as unknown as Node);
  }
  return tree;
}

/** Puts the parts back into the form of the editor. What did not change stays the same object, so the editor draws only what did. */
function packageOf(bundle: Bundle, near: WordState): WordState {
  const old = bundleOf(near), types = bundle.trees.get(contentTypes)!, sameTypes = types === old.trees.get(contentTypes);
  const partBytes = new Map([...near.partBytes].filter(([name]) => name === contentTypes || bundle.trees.has(name) || bundle.files.has(name)));
  for (const [name, bytes] of bundle.files) partBytes.set(name, bytes);
  let index = near.contentTypes;
  if (!sameTypes) {
    const attribute = (node: Node, name: string) => (node.attributes as { localName: string; value: string }[]).find(each => each.localName === name)?.value ?? "";
    const entries = (name: string, key: string) => new Map(types.children!.filter(each => each.localName === name).map(each => [attribute(each, key).toLowerCase(), attribute(each, "ContentType")]));
    index = { defaults: entries("Default", "Extension"), overrides: entries("Override", "PartName") };
    const bytes = new TextEncoder().encode(serializeOoxmlPart({ id: `part:${contentTypes}`, name: contentTypes, contentType: "application/xml", root: types } as unknown as OoxmlPart));
    typeTrees.set(bytes, types);
    partBytes.set(contentTypes, bytes);
  }
  const parts = new Map<string, OoxmlPart>();
  for (const [name, root] of bundle.trees) {
    if (name === contentTypes) continue;
    const was = near.parts.get(name);
    const contentType = was?.contentType ?? index.overrides.get(name.toLowerCase()) ?? index.defaults.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase()) ?? "application/xml";
    parts.set(name, was && was.root as unknown === root ? was : { id: `part:${name}`, name, contentType, root } as unknown as OoxmlPart);
  }
  const relationships = new Map(near.relationships);
  let externalTargets = near.externalTargets, order = Math.max(0, ...[...near.relationships.values()].flat().map(({ order }) => order));
  for (const [name, root] of bundle.trees) {
    if (!name.endsWith(".rels") || root === old.trees.get(name)) continue;
    const owner = ownerOf(name), was = near.relationships.get(owner) ?? [];
    const records = root.children!.filter(({ children }) => children).map((each): RelationshipRecord => {
      const attribute = (local: string) => (each.attributes as { localName: string; value: string }[]).find(({ localName }) => localName === local)?.value ?? "";
      const [id, rawTarget, targetMode] = [attribute("Id"), attribute("Target"), attribute("TargetMode") === "External" ? "External" as const : "Internal" as const], same = was.find(one => one.id === id);
      return same && same.rawTarget === rawTarget && same.targetMode === targetMode ? same : { ownerPart: owner, id, type: attribute("Type"), rawTarget, targetMode, order: ++order };
    });
    relationships.set(owner, records);
    externalTargets = [...externalTargets.filter(({ ownerPart, id }) => ownerPart !== owner || records.some(each => each.id === id)),
      ...records.filter(each => each.targetMode === "External" && !externalTargets.some(({ ownerPart, id }) => ownerPart === owner && id === each.id)).map(({ id, type, rawTarget }) => ({ ownerPart: owner, id, type, rawTarget, sinkSafe: /^(?:https?|mailto|tel):/iu.test(rawTarget) }))];
  }
  for (const owner of near.relationships.keys()) if (owner !== "/" && !parts.has(owner) && !partBytes.has(owner)) relationships.delete(owner);
  const made: WordState = Object.freeze({ ...near, parts, partBytes, relationships, externalTargets, contentTypes: index });
  bundles.set(made, bundle);
  return made;
}

export const mergeWord = (base: WordState, mine: WordState, theirs: WordState, version: string, names?: Names) => packageOf(mergeBundles(bundleOf(base), bundleOf(mine), bundleOf(theirs), version, names), theirs);
export const alignWord = (base: WordState, next: WordState, version: string) => packageOf(alignBundles(bundleOf(base), bundleOf(next), version), base);
export const renamedWord = (states: WordState[], names: Names) => renamedBundles(states.map(bundleOf), names).map((bundle, at) => bundle === bundleOf(states[at]!) ? states[at]! : packageOf(bundle, states[at]!));
export const wordDifference = (before: WordState, after: WordState): BundleDifference | undefined => before === after ? undefined : bundleDifference(bundleOf(before), bundleOf(after));
export const changedWord = (before: WordState, change: BundleDifference) => packageOf(changedBundle(bundleOf(before), change), before);
