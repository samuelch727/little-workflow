import type { LiveKind } from "./kinds.ts";
import { blocksOf, readText, writeText } from "../office/markdown.ts";
import { mergeText } from "./sequences.ts";

// A markdown document is its text. Its blocks, such as a paragraph, a list or a table, are what people work on.

/** `[from, to]` stands for blocks that stayed, by their places before. */
export type BlocksDifference = ([number, number] | string)[];

export const markdownKind: LiveKind<string, BlocksDifference> = {
  name: "markdown",
  read: readText,
  write: writeText,
  merge: (base, mine, theirs) => base === mine ? theirs : base === theirs || mine === theirs ? mine : mergeText(base, mine, theirs),
  align: (_, next) => next,
  difference(before, after) {
    if (before === after) return;
    const [was, now] = [blocksOf(before), blocksOf(after)], difference: BlocksDifference = [];
    let start = 0, end = 0;
    while (start < was.length && start < now.length && was[start] === now[start]) start++;
    while (end < was.length - start && end < now.length - start && was[was.length - 1 - end] === now[now.length - 1 - end]) end++;
    if (start) difference.push([0, start]);
    difference.push(...now.slice(start, now.length - end));
    if (end) difference.push([was.length - end, was.length]);
    return difference;
  },
  changed(before, difference) {
    const was = blocksOf(before);
    return difference.map(each => typeof each === "string" ? each : was.slice(each[0], each[1]).join("")).join("");
  },
};
