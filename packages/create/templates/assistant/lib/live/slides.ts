import { readPptx, writePptx, type PackagePart, type PptxPackage } from "@pptx-editor.dev/core/store";
import { Unreadable } from "../office/unreadable.ts";
import { alignBundles, bundleDifference, changedBundle, mergeBundles, renamedBundles, type Bundle, type BundleDifference } from "./bundles.ts";
import type { Names } from "./kinds.ts";
import { indexOf, type Node } from "./trees.ts";

// A deck that several people have open, in the form that the slides editor keeps it in.

export type SlidesState = PptxPackage;

export function readSlidesFile(bytes: Uint8Array): SlidesState {
  const read = readPptx(bytes);
  if (!read.ok) throw new Unreadable("This PowerPoint file can't be opened.");
  return read.pkg;
}
export const writeSlidesFile = (state: SlidesState) => writePptx(state);

const bundles = new WeakMap<SlidesState, Bundle>();
function bundleOf(state: SlidesState): Bundle {
  let bundle = bundles.get(state);
  if (!bundle) {
    const trees = new Map<string, Node>(), files = new Map<string, Uint8Array>();
    for (const [name, part] of state.parts) { if (part.kind === "xml") trees.set(name, part.xml.root as unknown as Node); else files.set(name, part.bytes); }
    bundles.set(state, bundle = { trees, files });
  }
  return bundle;
}

function packageOf(bundle: Bundle, ...near: SlidesState[]): SlidesState {
  const parts = new Map<string, PackagePart>();
  const same = (name: string, part: Node | Uint8Array) => near.map(({ parts }) => parts.get(name)).find(was => was && (was.kind === "xml" ? was.xml.root as unknown : was.bytes) === part);
  for (const [name, root] of bundle.trees) {
    // The editor counts on: its next node gets a number that no node had.
    const nextId = () => Math.max(1, ...near.map(({ parts }) => parts.get(name)).map(was => was?.kind === "xml" ? was.xml.nextId : 1), ...[...indexOf(root).keys()].map(id => /^n\d+$/u.test(id) ? Number(id.slice(1)) + 1 : 1));
    parts.set(name, same(name, root) ?? { kind: "xml", partName: name, xml: { partName: name, root, nextId: nextId() } } as unknown as PackagePart);
  }
  for (const [name, bytes] of bundle.files) parts.set(name, same(name, bytes) ?? { kind: "binary", partName: name, bytes });
  const made: SlidesState = { parts };
  bundles.set(made, bundle);
  return made;
}

export const mergeSlides = (base: SlidesState, mine: SlidesState, theirs: SlidesState, version: string, names?: Names) => packageOf(mergeBundles(bundleOf(base), bundleOf(mine), bundleOf(theirs), version, names), theirs, mine);
export const alignSlides = (base: SlidesState, next: SlidesState, version: string) => packageOf(alignBundles(bundleOf(base), bundleOf(next), version), base, next);
export const renamedSlides = (states: SlidesState[], names: Names) => renamedBundles(states.map(bundleOf), names).map((bundle, at) => bundle === bundleOf(states[at]!) ? states[at]! : packageOf(bundle, states[at]!));
export const slidesDifference = (before: SlidesState, after: SlidesState): BundleDifference | undefined => before === after ? undefined : bundleDifference(bundleOf(before), bundleOf(after));
export const changedSlides = (before: SlidesState, change: BundleDifference) => packageOf(changedBundle(bundleOf(before), change), before);
