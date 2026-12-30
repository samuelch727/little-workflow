/** A reading aid, not the serialization kept on disk. Short records stay on one line. */
export function readingView(text: string): string {
  // An unquoted line of digits may be a long identifier. Never round it to a JS number.
  if (!/^\s*[[{"]/u.test(text)) return text;
  try {
    // Engines with source-aware parsing can keep integer IDs as JSON numbers
    // without ever emitting their rounded Number representation.
    const { rawJSON } = JSON as JSON & { rawJSON?: (value: string) => unknown };
    return record(JSON.parse(text, rawJSON && ((_key, value, context?: { source?: string }) => {
      if (typeof value === "number" && !Number.isSafeInteger(value) && context?.source &&
          (Number.isInteger(value) || !Number.isFinite(value))) return rawJSON(context.source);
      return value;
    })), 0);
  } catch {
    return text;
  }
}

function record(value: unknown, depth: number): string {
  const flat = JSON.stringify(value);
  if (flat.length <= 2000 || depth >= 64) return flat;
  // A raw JSON number is an object too. Keep even an unusually long ID intact.
  if (/^-?\d/u.test(flat)) return flat;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return `[\n${value.map(item => record(item, depth + 1)).join(",\n")}\n]`;
  if (value && typeof value === "object") {
    const fields = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${record(item, depth + 1)}`);
    return `{\n${fields.join(",\n")}\n}`;
  }
  return flat;
}

export type Query = { find?: string | string[] | undefined; leaveOut?: string | string[] | undefined; from?: number | undefined };
type Page = { characters: number; places?: number; parts: { at: number; text: string }[]; next?: number };
const PAGE = 12_000;

function words(value: Query["find"]) {
  return [...new Set([value ?? []].flat().filter(Boolean))];
}

/** All public offsets count Unicode code points. Clip only after selecting the original
 * lines/windows, so a page can resume after the word that selected a very long run. */
export function readPage(text: string, { find, leaveOut, from = 0 }: Query): Page {
  const chars = /[\u{10000}-\u{10FFFF}]/u.test(text) ? [...text] : text;
  const page: Page = { characters: chars.length, parts: [] };
  let left = PAGE;
  function add(start: number, end: number) {
    const at = Math.max(start, from);
    if (at >= end || page.next !== undefined) return;
    if (!left || page.parts.length >= 128) {
      page.next = at;
      return;
    }
    const until = Math.min(end, at + left);
    const slice = chars.slice(at, until);
    page.parts.push({ at, text: typeof slice === "string" ? slice : slice.join("") });
    left -= until - at;
    if (until < end) page.next = until;
  }

  const yes = words(find), no = words(leaveOut);
  if (!yes.length && !no.length) {
    add(0, chars.length);
    return page;
  }

  let places = 0;
  let start = -1, end = -1;
  function select(a: number, b: number) {
    if (b > from) places++;
    if (a > end || start < 0) {
      add(start, end);
      start = a;
    }
    end = Math.max(b, end);
  }

  if (no.length) {
    const include = yes.map(word => word.toLowerCase());
    const exclude = no.map(word => word.toLowerCase());
    let at = 0;
    for (const line of text.split("\n")) {
      const lower = line.toLowerCase();
      const until = at + (typeof chars === "string" ? line.length : [...line].length);
      if (!exclude.some(w => lower.includes(w)) && (!include.length || include.some(w => lower.includes(w)))) {
        // Keep the newline between adjacent selected lines.
        select(at === end + 1 && start >= 0 ? end : at, until);
      }
      at = until + 1;
    }
  } else {
    // Literal lookahead includes overlapping hits. Use original indices even if a
    // character changes length when lowercased. At a shared start take the longest hit.
    const pattern = yes.sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const hits = new RegExp(`(?=(${pattern.join("|")}))`, "giu");
    let previous = 0, at = 0;
    for (const hit of text.matchAll(hits)) {
      at += typeof chars === "string" ? hit.index - previous : [...text.slice(previous, hit.index)].length;
      previous = hit.index;
      const width = typeof chars === "string" ? hit[1]!.length : [...hit[1]!].length;
      select(Math.max(0, at - 200), Math.min(chars.length, at + width + 300));
    }
  }
  add(start, end);
  return { ...page, places };
}
