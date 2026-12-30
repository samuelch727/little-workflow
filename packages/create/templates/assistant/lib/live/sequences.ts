// Two people changed the same list or text. This puts both changes into one, and always gives an answer.

type Same<Item> = (one: Item, other: Item) => boolean;

/** For each item of `before`, where it is in `after`, or -1. Myers' way of finding the shortest difference. */
export function matches<Item>(before: ArrayLike<Item>, after: ArrayLike<Item>, same: Same<Item> = Object.is): Int32Array {
  const found = new Int32Array(before.length).fill(-1);
  let start = 0, endBefore = before.length, endAfter = after.length;
  while (start < endBefore && start < endAfter && same(before[start]!, after[start]!)) { found[start] = start; start++; }
  while (endBefore > start && endAfter > start && same(before[endBefore - 1]!, after[endAfter - 1]!)) found[--endBefore] = --endAfter;
  const n = endBefore - start, m = endAfter - start;
  if (!n || !m) return found;
  // Two texts that have little in common count as replaced. Looking for the last common letter would only take time.
  const most = Math.min(n + m, 1000), steps: Int32Array[] = [];
  let reach = new Int32Array(2 * most + 3);
  const middle = most + 1;
  for (let depth = 0; depth <= most; depth++) {
    steps.push(reach.slice());
    for (let line = -depth; line <= depth; line += 2) {
      let x = line === -depth || line !== depth && reach[middle + line - 1]! < reach[middle + line + 1]! ? reach[middle + line + 1]! : reach[middle + line - 1]! + 1;
      let y = x - line;
      while (x < n && y < m && same(before[start + x]!, after[start + y]!)) { x++; y++; }
      reach[middle + line] = x;
      if (x < n || y < m) continue;
      for (let back = depth, atX = n, atY = m; back >= 0; back--) {
        const past = steps[back]!, now = atX - atY;
        const came = now === -back || now !== back && past[middle + now - 1]! < past[middle + now + 1]! ? now + 1 : now - 1;
        const fromX = back ? past[middle + came]! : 0, fromY = back ? fromX - came : 0;
        while (atX > fromX && atY > fromY) { atX--; atY--; found[start + atX] = start + atY; }
        atX = fromX; atY = fromY;
      }
      return found;
    }
  }
  return found;
}

/** The same for a text, given as its letters. Whole words first, because letters alone find some that are the same by chance. */
export function letterMatches(before: readonly string[], after: readonly string[]): Int32Array {
  const found = new Int32Array(before.length).fill(-1), old = words(before), now = words(after), ends = { start: before.length, text: "" };
  let pastOld = 0, pastNow = 0;
  matches([...old, ends], [...now, { ...ends, start: after.length }], (one, other) => one.text === other.text).forEach((to, at) => {
    if (to < 0) return;
    const { text, start } = old[at] ?? ends, place = now[to]?.start ?? after.length, end = start + [...text].length;
    matches(before.slice(pastOld, start), after.slice(pastNow, place)).forEach((letter, index) => { if (letter >= 0) found[pastOld + index] = pastNow + letter; });
    for (let letter = start; letter < end; letter++) found[letter] = place + letter - start;
    pastOld = end; pastNow = place + end - start;
  });
  return found;
}
/** Chinese and Japanese have no spaces, so there each letter counts as a word. */
const inWord = /^[\p{L}\p{N}_]$/u, alone = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]$/u;
function words(letters: readonly string[]) {
  const found: { text: string; start: number }[] = [];
  let open = false;
  letters.forEach((letter, start) => {
    const one = alone.test(letter), goesOn = !one && inWord.test(letter);
    if (open && goesOn) found.at(-1)!.text += letter;
    else if (one || goesOn) found.push({ text: letter, start });
    open = goesOn;
  });
  return found;
}

/**
 * What both made of `base`. What one of them removed is gone, and what each put in stays, `theirs` first where it is the
 * same place. `kept` joins the three forms of an item that is in all of them.
 */
export function combine<Item>(base: ArrayLike<Item>, mine: ArrayLike<Item>, theirs: ArrayLike<Item>, same: Same<Item>, kept: (base: Item, mine: Item, theirs: Item) => Item = (_, mine) => mine,
  inMine = matches(base, mine, same), inTheirs = matches(base, theirs, same)): Item[] {
  const result: Item[] = [];
  const oldMine = new Uint8Array(mine.length), oldTheirs = new Uint8Array(theirs.length);
  for (const at of inMine) if (at >= 0) oldMine[at] = 1;
  for (const at of inTheirs) if (at >= 0) oldTheirs[at] = 1;
  let i = 0, j = 0;
  for (let at = 0; ; at++) {
    const theirsNew: Item[] = [], mineNew: Item[] = [];
    while (j < theirs.length && !oldTheirs[j]) theirsNew.push(theirs[j++]!);
    while (i < mine.length && !oldMine[i]) mineNew.push(mine[i++]!);
    result.push(...theirsNew);
    // Both did the same thing.
    if (theirsNew.length !== mineNew.length || !theirsNew.every((item, index) => same(item, mineNew[index]!))) result.push(...mineNew);
    if (at === base.length) return result;
    const m = inMine[at]!, t = inTheirs[at]!;
    if (m >= 0) i = m + 1;
    if (t >= 0) j = t + 1;
    if (m >= 0 && t >= 0) result.push(kept(base[at]!, mine[m]!, theirs[t]!));
  }
}

/** The part in which three texts differ. Most of a long text is the same in all of them. */
function common(texts: string[]) {
  const [first] = texts as [string], shortest = Math.min(...texts.map(({ length }) => length));
  let start = 0, end = 0;
  while (start < shortest && texts.every(text => text.charCodeAt(start) === first.charCodeAt(start))) start++;
  while (end < shortest - start && texts.every(text => text.charCodeAt(text.length - 1 - end) === first.charCodeAt(first.length - 1 - end))) end++;
  // Not in the middle of a word, nor of a letter that has two parts, such as an emoji.
  for (let left = 200; start && left && goesOn.test(first[start - 1]!); left--) start--;
  for (let left = 200; end && left && goesOn.test(first[first.length - end]!); left--) end--;
  return { start, end };
}
const goesOn = /[\p{L}\p{N}_\ud800-\udfff]/u;

export function mergeText(base: string, mine: string, theirs: string): string {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const { start, end } = common([base, mine, theirs]), part = (text: string) => [...text.slice(start, text.length - end)];
  const letters = part(base), changed = part(mine), other = part(theirs);
  return base.slice(0, start) + combine(letters, changed, other, Object.is, letter => letter, letterMatches(letters, changed), letterMatches(letters, other)).join("") + base.slice(base.length - end);
}

/** Where a cursor goes when the text around it changes. It stays behind the letter that it stood behind. */
export function mapOffset(offset: number, before: string, after: string): number {
  if (before === after) return Math.min(offset, after.length);
  const { start, end } = common([before, after]);
  if (offset <= start) return offset;
  if (offset > before.length - end) return offset + after.length - before.length;
  // In letters, which can be longer than one.
  const letters = [...before.slice(start, offset)].length, now = [...after.slice(start, after.length - end)], found = letterMatches([...before.slice(start, before.length - end)], now);
  for (let at = letters - 1; at >= 0; at--) if (found[at]! >= 0) return start + now.slice(0, found[at]! + 1).join("").length;
  return start;
}
