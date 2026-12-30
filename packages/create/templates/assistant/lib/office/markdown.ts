import { marked } from "marked";
import { Unreadable } from "./unreadable.ts";

// Markdown documents. The text is the document. Its blocks are what people and the assistant work on: a heading, a
// paragraph, a whole list or table.

/** The text cut where each block begins. Put together again it is the same text. */
export function blocksOf(text: string): string[] {
  const about = aboutOf(text), blocks: string[] = [];
  let before = "";
  if (about) { blocks.push(about); text = text.slice(about.length); }
  const first = blocks.length;
  for (const { type, raw } of marked.lexer(text)) {
    if (type !== "space") { blocks.push(before + raw); before = ""; }
    else if (blocks.length) blocks[blocks.length - 1] += raw;
    else before += raw;
  }
  if (before) blocks.push(before);
  // The lexer changes a tab here and there. Then the empty lines have to do.
  return blocks.slice(first).join("") === text ? blocks : [...blocks.slice(0, first), ...text.match(/(?:[^\n]*\S[^\n]*(?:\n|$))+(?:[^\S\n]*\n)*|^\s+/gu) ?? [text]];
}
/** Many programs write what a text is about between two lines of dashes at its beginning. */
const aboutOf = (text: string) => /^---\n(?:.*:.*\n)(?:.*\n)*?---(?:\n+|$)/u.exec(text)?.[0];
export const readText = (bytes: Uint8Array) => new TextDecoder().decode(bytes).replace(/\r\n?/gu, "\n");
export const writeText = (text: string) => new TextEncoder().encode(text);

/** The blocks with their numbers, for the assistant. */
export function markdownText(bytes: Uint8Array, from = 1, to = Infinity) {
  const blocks = blocksOf(readText(bytes)), lines = blocks.map((block, at) => ({ number: at + 1, text: block.trim() })).filter(({ number }) => number >= from && number <= to);
  return lines.map(({ number, text }) => `${number}: ${text}`).join("\n") || (blocks.length ? "There is nothing here." : "The document is empty.");
}

export type MarkdownChange =
  | { replace: string; with: string; block?: number; all?: boolean }
  | { after: number; markdown?: string; picture?: string }
  | { delete: number; to?: number }
  | { block: number; to?: number; markdown: string };

/** The numbers are the ones from before the first change. `linkTo` gives the address of a picture. */
export function changeMarkdown(bytes: Uint8Array, changes: MarkdownChange[], linkTo?: (picture: string) => string): Uint8Array {
  const blocks: (string | undefined)[] = blocksOf(readText(bytes)), added = new Map<number, string[]>(), count = blocks.length;
  const check = (number: number, least = 1) => { if (number < least || number > count) throw new Unreadable(`There is no block ${number}. The document has ${count}.`); return number; };
  const clear = (from: number, to = from) => { check(from); check(to); for (let at = from; at <= to; at++) blocks[at - 1] = undefined; };
  for (const change of changes) {
    if ("replace" in change) {
      const all = change.all ?? change.block === undefined;
      let found = 0;
      blocks.forEach((block, at) => {
        if (block === undefined || change.block !== undefined && at + 1 !== change.block || found && !all || !block.includes(change.replace)) return;
        found++;
        blocks[at] = all ? block.replaceAll(change.replace, () => change.with) : block.replace(change.replace, () => change.with);
      });
      if (!found) throw new Unreadable(`"${change.replace}" is not in ${change.block === undefined ? "the document" : `block ${change.block}`}.`);
    } else if ("after" in change) {
      const text = change.picture === undefined ? change.markdown : linkTo?.(change.picture);
      if (!text?.trim()) throw new Unreadable("Give markdown or a picture to put in.");
      check(change.after, 0);
      added.set(change.after, [...added.get(change.after) ?? [], text]);
    } else if ("delete" in change) clear(change.delete, change.to);
    else { clear(change.block, change.to); blocks[change.block - 1] = change.markdown; }
  }
  const all = [...added.get(0) ?? [], ...blocks.flatMap((block, at) => [...block?.trim() ? [block] : [], ...added.get(at + 1) ?? []])];
  // One empty line between two blocks, unless there were more.
  return writeText(all.map((block, at) => at === all.length - 1 ? `${block.replace(/\s+$/u, "")}\n` : /\n\n$/u.test(block) ? block : `${block.replace(/\s+$/u, "")}\n\n`).join(""));
}
