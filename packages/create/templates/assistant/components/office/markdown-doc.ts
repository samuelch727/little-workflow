import { Extension } from "@tiptap/core";
import { Fragment, type Node as DocNode, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { matches } from "@/lib/live/sequences";
import { blocksOf } from "@/lib/office/markdown";
import { linksIn, nodeOf, textOf, type Node } from "@/lib/office/markdown-nodes";
import type { Here } from "@/lib/rooms";
import { colorOf } from "./live";

type Written = { text: string; after: string };
export type Block = Written & { node: DocNode; pos: number };

/** Joins what the editor shows with the text of the document. A block that nobody touched here keeps its own text. */
export class MarkdownDoc {
  readonly #texts = new WeakMap<DocNode, Written>();
  readonly schema: Schema;
  constructor(schema: Schema) { this.schema = schema; }

  #read(text: string) {
    const links = linksIn(text);
    return blocksOf(text).filter(block => block.trim()).map((block): Written & { node: DocNode } => {
      const written = { text: block.trim(), after: /\s*$/u.exec(block)![0] }, node = this.#node(nodeOf(block, links), written.text);
      this.#texts.set(node, written);
      return { ...written, node };
    });
  }
  #node(shown: Node, text: string) {
    try { const node = this.schema.nodeFromJSON(shown); node.check(); return node; } catch { return this.schema.nodeFromJSON({ type: "source", content: [{ type: "text", text }] }); }
  }
  /** The whole text, as the editor shows it first. */
  docOf(text: string) {
    const nodes = this.#read(text).map(({ node }) => node);
    return this.schema.topNodeType.create(null, nodes.length ? nodes : [this.schema.nodes.paragraph!.create()]);
  }

  /** What stands in the editor, without the empty lines that somebody only began. */
  blocks(doc: DocNode): Block[] {
    const blocks: Block[] = [];
    doc.forEach((node, pos) => {
      let written = this.#texts.get(node);
      if (!written) this.#texts.set(node, written = { text: textOf(node.toJSON() as Node), after: "\n\n" });
      if (written.text) blocks.push({ ...written, node, pos });
    });
    return blocks;
  }
  textOf(doc: DocNode) {
    const blocks = this.blocks(doc);
    return blocks.map(({ text, after }, at) => {
      const next = blocks[at + 1];
      if (!next) return `${text}\n`;
      return text + (/\n[^\S\n]*\n/u.test(after) || after.includes("\n") && close(text, next.text) ? after : "\n\n");
    }).join("");
  }

  /** Makes the editor show another text. Only what is different changes, so everybody's cursor stays where it was. */
  show(state: EditorState, text: string): { transaction: Transaction; changed: [from: number, to: number][] } {
    const before = this.blocks(state.doc), after = this.#read(text), transaction = state.tr, changed: [number, number][] = [];
    const found = matches(before.map(({ text }) => text), after.map(({ text }) => text));
    const place = (pos: number) => transaction.mapping.map(pos);
    for (let old = 0, now = 0; old < before.length || now < after.length;) {
      if (old < before.length && found[old] === now) { old++; now++; continue; }
      let oldEnd = old, nowEnd = now;
      while (oldEnd < before.length && found[oldEnd]! < 0) oldEnd++;
      nowEnd = oldEnd < before.length ? found[oldEnd]! : after.length;
      for (; old < oldEnd && now < nowEnd; old++, now++) {
        const range = this.#into(transaction, place(before[old]!.pos), before[old]!.node, after[now]!.node);
        if (range) changed.push(range);
      }
      for (; old < oldEnd; old++) { const { pos, node } = before[old]!; transaction.delete(place(pos), place(pos + node.nodeSize)); }
      if (now < nowEnd) {
        const last = before[old - 1], at = last ? transaction.mapping.map(last.pos + last.node.nodeSize, 1) : 0, nodes = after.slice(now, nowEnd).map(({ node }) => node), only = transaction.doc.firstChild!;
        // An empty document has one empty line, and that makes room.
        const empty = !before.length && transaction.doc.childCount === 1 && only.isTextblock && !only.content.size;
        transaction.replaceWith(at, empty ? only.nodeSize : at, nodes);
        changed.push([at, at + Fragment.from(nodes).size]);
        now = nowEnd;
      }
    }
    // The blocks that changed only in part have to know their text too.
    let at = 0;
    transaction.doc.forEach(node => { if (after[at] && node.eq(after[at]!.node)) this.#texts.set(node, after[at++]!); });
    const { mapping } = transaction;
    return { transaction: transaction.setMeta("addToHistory", false).setMeta(live, { shown: true }), changed: changed.map(([from, to]) => [Math.min(from, mapping.map(from)), to]) };
  }
  /** Changes one block into another, letter by letter where that works. */
  #into(transaction: Transaction, pos: number, before: DocNode, after: DocNode): [number, number] | undefined {
    if (before.eq(after)) return;
    const start = before.sameMarkup(after) ? before.content.findDiffStart(after.content) : null, end = start === null ? null : before.content.findDiffEnd(after.content as never);
    if (start !== null && end) {
      const overlap = Math.max(0, start - Math.min(end.a, end.b)), [a, b] = [end.a + overlap, end.b + overlap], slice = after.slice(start, b);
      try {
        if (before.replace(start, a, slice).eq(after)) { transaction.step(new ReplaceStep(pos + 1 + start, pos + 1 + a, slice)); return [pos + 1 + start, pos + 1 + b]; }
      } catch { /* Not every part fits into every other one. Then the whole block is a new one. */ }
    }
    transaction.replaceWith(pos, pos + before.nodeSize, after);
    return [pos, pos + after.nodeSize];
  }

  /** A place in the document that is the same for everybody: a block and how far into it. */
  pointAt(doc: DocNode, pos: number): Point {
    const blocks = this.blocks(doc), at = blocks.findLastIndex(block => block.pos <= pos);
    return at < 0 ? { block: 0, at: 0 } : { block: at, at: Math.min(pos - blocks[at]!.pos, blocks[at]!.node.nodeSize) };
  }
  posOf(doc: DocNode, { block, at }: Point) {
    const found = this.blocks(doc)[block];
    // Always in a line of text, also when the block is shorter here.
    return found ? Selection.near(doc.resolve(found.pos + Math.max(0, Math.min(at, found.node.nodeSize - 1))), -1).head : doc.content.size;
  }
}
/** Whether two blocks can stand in lines that follow each other, as in the text they came from. */
const close = (text: string, next: string) => /^(?:#{1,6}\s|```|~~~|[-*_]{3,}$|---\n|\[[^\]]+\]:)/u.test(text) || /^(?:#{1,6}\s|```|~~~|[-*+>]\s|1[.)]\s)/u.test(next) && !/^(?:[-*+>]|\d+[.)]|\|)/u.test(text);

export type Point = { block: number; at: number };
export type Cursor = { from: Point; to: Point };

type Told = { shown?: boolean; people?: Here[]; written?: [number, number][]; over?: number };
type Shown = { people: DecorationSet; written: DecorationSet };
/** What others do in the document: where they are, and what the assistant wrote a moment ago. */
export const live = new PluginKey<Shown>("live");

const isPoint = (point: unknown): point is Point => typeof (point as Point)?.block === "number" && typeof (point as Point).at === "number";
export const OthersInside = Extension.create<{ doc: () => MarkdownDoc | undefined }>({
  name: "others",
  addOptions: () => ({ doc: () => undefined }),
  addProseMirrorPlugins() {
    const find = this.options.doc, empty = DecorationSet.empty;
    return [new Plugin<Shown>({
      key: live,
      state: {
        init: () => ({ people: empty, written: empty }),
        apply(transaction, before) {
          const told = transaction.getMeta(live) as Told | undefined, map = (set: DecorationSet) => transaction.docChanged ? set.map(transaction.mapping, transaction.doc) : set;
          let { people, written } = { people: map(before.people), written: map(before.written) };
          if (told?.people) people = DecorationSet.create(transaction.doc, told.people.flatMap(here => around(transaction.doc, find(), here)));
          if (told?.written) written = written.add(transaction.doc, told.written.map(([from, to]) => Decoration.inline(from, to, { class: "just-written" }, { since: told.over })));
          else if (told?.over) written = written.remove(written.find(undefined, undefined, spec => spec.since === told.over));
          return { people, written };
        },
      },
      props: { decorations(state) { const { people, written } = live.getState(state)!; return people.add(state.doc, written.find()); } },
    })];
  },
});

function around(doc: DocNode, reads: MarkdownDoc | undefined, { page, person, name, cursor }: Here): Decoration[] {
  const { from, to } = (cursor ?? {}) as Partial<Cursor>;
  if (!reads || !isPoint(from) || !isPoint(to)) return [];
  const [start, end] = [reads.posOf(doc, from), reads.posOf(doc, to)], color = colorOf(person);
  const caret = () => Object.assign(document.createElement("span"), { className: "live-caret", ariaHidden: "true" });
  return [
    ...start === end ? [] : [Decoration.inline(Math.min(start, end), Math.max(start, end), { style: `background: color-mix(in srgb, ${color} 22%, transparent)` })],
    // Its name shows for a moment each time the person goes on.
    Decoration.widget(end, () => { const mark = caret(); mark.style.setProperty("--person", color); mark.dataset.name = name.split(" ")[0]!; return mark; }, { key: `${page}-${end}`, side: 10, ignoreSelection: true }),
  ];
}
