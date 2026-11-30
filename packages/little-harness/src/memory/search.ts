import type { FileEntry, FileWriter } from "../types.js";
import { memorySummary } from "./memory.js";

export const SEARCH_FILES_TOOL_NAME = "search_files";

const MAX_TEXT_BYTES = 1024 * 1024;
const STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "were", "with"]);
const WORDS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu;
const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function* terms(text: string, includeCjkCharacters = false): Generator<string> {
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(WORDS)) {
    if (CJK.test(word)) {
      const chars = [...word];
      if (chars.length === 1 || includeCjkCharacters) yield* chars;
      for (let i = 1; i < chars.length; i++) yield chars[i - 1]! + chars[i]!;
    } else if ([...word].length > 1 && !STOP_WORDS.has(word)) {
      yield word;
    }
  }
}

type Match = { path: string; summary?: string; lines: string[] };
export type SearchEntry = Pick<FileEntry, "path" | "bytes"> & { relativePath: string };

export async function searchMemoryFiles(
  files: FileWriter,
  entries: readonly SearchEntry[],
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ matches: Match[]; more: number }> {
  const wanted = new Set(terms(query));
  if (wanted.size === 0) return { matches: [], more: 0 };

  const found: { match: Match; weights: Map<string, number>; score: number }[] = [];
  const frequency = new Map<string, number>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    const weights = new Map<string, number>();
    const match: Match = { path: entry.path, lines: [] };
    const weigh = (value: string, weight: number) => {
      let matched = false;
      for (const term of terms(value, true)) {
        if (!wanted.has(term)) continue;
        matched = true;
        if (!weights.has(term)) weights.set(term, weight);
      }
      return matched;
    };

    weigh(entry.relativePath, 3);
    const content = await readSearchText(files, entry);
    if (content !== undefined) {
      const summary = memorySummary(content.bytes);
      if (summary !== undefined) {
        match.summary = summary;
        weigh(summary, 2);
      }
      for (const line of content.text.split(/\r?\n/u)) {
        if (weigh(line, 1) && match.lines.length < 3) {
          match.lines.push([...line.trim()].slice(0, 200).join(""));
        }
      }
    }
    if (weights.size === 0) continue;
    for (const term of weights.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    found.push({ match, weights, score: 0 });
  }

  for (const file of found) {
    // Use the strongest field per term and weigh rarer terms more heavily.
    for (const term of wanted) {
      const weight = file.weights.get(term);
      if (weight !== undefined) file.score += weight * (1 + Math.log((1 + entries.length) / (1 + frequency.get(term)!)));
    }
  }
  found.sort((a, b) => b.score - a.score || (a.match.path < b.match.path ? -1 : a.match.path > b.match.path ? 1 : 0));
  return { matches: found.slice(0, limit).map(({ match }) => match), more: Math.max(0, found.length - limit) };
}

async function readSearchText(files: FileWriter, entry: SearchEntry) {
  if (entry.bytes !== undefined && entry.bytes > MAX_TEXT_BYTES) return undefined;

  const data = await files.read(entry.path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (data === undefined || data.content.length > MAX_TEXT_BYTES) return undefined;
  try {
    const text = utf8.decode(data.content);
    if (/[\u0000-\u0008\u000e-\u001f]/u.test(text)) return undefined;
    return { bytes: data.content, text };
  } catch {
    return undefined;
  }
}
