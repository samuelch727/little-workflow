// Who or what is tagged in a message, such as @Finance or @HR app. The page and the app read it in the same way.

const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Spaces and capitals don't count, so @hrapp is the HR app. */
const bare = (name: string) => name.replace(/\s+/gu, "").toLowerCase();

/** Finds these names behind an @. A name can have spaces in it, so the longest one that fits counts. */
function tagsOf(names: string[]) {
  const longest = [...names].sort((a, b) => b.length - a.length).map(name => name.trim().split(/\s+/u).map(plain).join("\\s*"));
  return new RegExp(`(?<![\\p{L}\\p{N}@])@(${longest.join("|")})(?![\\p{L}\\p{N}])`, "giu");
}

/** The ones that are tagged in a text, each one once. */
export function taggedIn<Named extends { name: string }>(text: string, all: Named[]) {
  if (!all.length) return [];
  const found = [...text.matchAll(tagsOf(all.map(({ name }) => name)))].map(([, name]) => bare(name!));
  return all.filter(({ name }, at) => found.includes(bare(name)) && all.findIndex(each => bare(each.name) === bare(name)) === at);
}

/** Cuts a text at its tags and links, to show them. */
export function piecesOf<Named extends { name: string }>(text: string, all: Named[]): { text: string; tag?: Named; href?: string }[] {
  // Every second piece is a name.
  return (all.length ? text.split(tagsOf(all.map(({ name }) => name))) : [text]).flatMap((piece, at) => at % 2
    ? { text: `@${piece}`, tag: all.find(({ name }) => bare(name) === bare(piece)) } : linksIn(piece));
}

/** A full stop or a bracket at the end is not part of a link. */
const link = /(https?:\/\/[^\s<>"]*[^\s<>"'.,;:!?)\]}])/u;
const linksIn = (text: string) => text.split(link).flatMap((piece, at) => at % 2 ? { text: piece, href: piece } : piece ? { text: piece } : []);

/** What the person is typing behind an @ now, when it can still become one of these names. Any word of a name can come first. */
export function tagBegun<Named extends { name: string }>(text: string, cursor: number, all: Named[]) {
  const [begun, typed = ""] = /(?<![\p{L}\p{N}@])@([^@\n]*)$/u.exec(text.slice(0, cursor)) ?? [];
  if (begun === undefined) return undefined;
  const so = bare(typed);
  const isWhole = all.some(({ name }) => bare(name) === so);
  if (/^\s/u.test(typed) || isWhole && /\s$/u.test(typed)) return undefined;
  const starts = (name: string) => bare(name).startsWith(so);
  const inside = (name: string) => name.split(/\s+/u).some((_, at, words) => at > 0 && bare(words.slice(at).join("")).startsWith(so));
  const choices = [...all.filter(({ name }) => bare(name) === so), ...all.filter(({ name }) => bare(name) !== so && starts(name)), ...all.filter(({ name }) => !starts(name) && inside(name))];
  return choices.length > (isWhole ? 1 : 0) ? { start: cursor - begun.length, choices } : undefined;
}

/** A name in LittleDB as people read it: "order-more-tyres" is "Order more tyres". */
export const titled = (name: string) => name.replaceAll("-", " ").replace(/^./u, first => first.toUpperCase());
