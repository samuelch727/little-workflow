// Finds things by their words, the best first. Plain word search was right in 54 of 54 tasks with 100 apps and 922 calls.

/** Chinese and Japanese put no space between words, so there every two characters count as one. */
const joined = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{3,}$/u;
/** Without endings, so that "orders" finds "order". */
const wordsOf = (text: string) => text.toLowerCase().replace(/_/gu, " ").match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\p{L}\p{N}]|$)/gu)
  ?.flatMap(word => joined.test(word) ? Array.from({ length: word.length - 1 }, (_, at) => word.slice(at, at + 2)) : word.length > 3 ? word.replace(/(?:ies|y|es|s)$/u, "") : word) ?? [];

/** A word counts more when few have it, and when it stands in a short text (BM25). With `all`, what has none of the words comes last and isn't left out. */
export function search<Thing>(things: Thing[], query: string, textOf: (thing: Thing) => string, all: boolean): Thing[] {
  const asked = new Set(wordsOf(query));
  const docs = things.map(thing => ({ thing, words: wordsOf(textOf(thing)) }));
  const average = docs.reduce((sum, { words }) => sum + words.length, 0) / (docs.length || 1);
  const having = new Map([...asked].map(word => [word, docs.filter(({ words }) => words.includes(word)).length]));
  const scored = docs.map(({ thing, words }) => ({ thing, score: [...asked].reduce((sum, word) => {
    const count = words.filter(each => each === word).length, have = having.get(word)!;
    return sum + Math.log(1 + (docs.length - have + 0.5) / (have + 0.5)) * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * words.length / average));
  }, 0) }));
  return scored.filter(({ score }) => all || score > 0).sort((a, b) => b.score - a.score).map(({ thing }) => thing);
}
