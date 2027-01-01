/** Finds tools by the words of a request: BM25 over what each server and tool say about themselves. */

const K1 = 1.2;
const B = 0.75;
/** Scripts that don't put spaces between words. Their text is compared by pairs of characters. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;

export function searchWords(text: string): string[] {
  const words: string[] = [];
  const spaced = text.replace(UNSPACED, (run) => {
    const signs = [...run];
    if (signs.length === 1) words.push(run);
    for (let at = 0; at + 1 < signs.length; at++) words.push(signs[at]! + signs[at + 1]!);
    return " ";
  });
  const split = spaced.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  // "issues" finds "issue", and "companies" finds "company".
  for (const word of split) words.push(word.length > 3 ? word.replace(/ies$/u, "y").replace(/(?<![su])s$/u, "") : word);
  return words;
}

/** Ranks the entries for a request, best first. An entry without any of its words is left out. */
export function searchIndex<Entry>(entries: readonly Entry[], textOf: (entry: Entry) => string): (query: string) => Entry[] {
  const seenIn = new Map<string, number>();
  const documents = entries.map((entry) => {
    const counts = new Map<string, number>();
    const words = searchWords(textOf(entry));
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const word of counts.keys()) seenIn.set(word, (seenIn.get(word) ?? 0) + 1);
    return { entry, counts, length: words.length };
  });
  const average = documents.reduce((sum, { length }) => sum + length, 0) / (documents.length || 1) || 1;
  return (query) => {
    const asked = [...new Set(searchWords(query))];
    return documents.map(({ entry, counts, length }) => ({
      entry,
      score: asked.reduce((sum, word) => {
        const count = counts.get(word);
        if (count === undefined) return sum;
        const among = seenIn.get(word)!;
        const rarity = Math.log(1 + (documents.length - among + 0.5) / (among + 0.5));
        return sum + rarity * (count * (K1 + 1)) / (count + K1 * (1 - B + B * length / average));
      }, 0),
    })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ entry }) => entry);
  };
}
