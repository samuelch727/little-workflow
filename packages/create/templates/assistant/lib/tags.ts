// Who is tagged in a message, such as @Finance. The page and the app read it in the same way.

const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Finds the tags of these assistants. A name can have spaces in it, so the longest one that fits counts. */
function tagsOf(names: string[]) {
  const longest = [...names].sort((a, b) => b.length - a.length).map(plain);
  return new RegExp(`(?<![\\p{L}\\p{N}@])@(${longest.join("|")})(?![\\p{L}\\p{N}])`, "giu");
}

/** The assistants that are tagged in a text, each one once. */
export function taggedIn<Assistant extends { name: string }>(text: string, assistants: Assistant[]) {
  if (!assistants.length) return [];
  const found = [...text.matchAll(tagsOf(assistants.map(({ name }) => name)))].map(([, name]) => name!.toLowerCase());
  return assistants.filter(({ name }, at) => found.includes(name.toLowerCase()) && assistants.findIndex(each => each.name.toLowerCase() === name.toLowerCase()) === at);
}

/** Cuts a text at its tags and links, to show them. */
export function piecesOf<Assistant extends { name: string }>(text: string, assistants: Assistant[]): { text: string; tag?: Assistant; href?: string }[] {
  // Every second piece is a name.
  return (assistants.length ? text.split(tagsOf(assistants.map(({ name }) => name))) : [text]).flatMap((piece, at) => at % 2
    ? { text: `@${piece}`, tag: assistants.find(({ name }) => name.toLowerCase() === piece.toLowerCase()) } : linksIn(piece));
}

/** A full stop or a bracket at the end is not part of a link. */
const link = /(https?:\/\/[^\s<>"]*[^\s<>"'.,;:!?)\]}])/u;
const linksIn = (text: string) => text.split(link).flatMap((piece, at) => at % 2 ? { text: piece, href: piece } : piece ? { text: piece } : []);

/** What the person is typing behind an @ now, when it can still become one of these names. */
export function tagBegun<Assistant extends { name: string }>(text: string, cursor: number, assistants: Assistant[]) {
  const [begun, typed = ""] = /(?<![\p{L}\p{N}@])@([^@\n]*)$/u.exec(text.slice(0, cursor)) ?? [];
  if (begun === undefined) return undefined;
  const choices = assistants.filter(({ name }) => name.toLowerCase().startsWith(typed.toLowerCase()) && name.toLowerCase() !== typed.toLowerCase());
  return choices.length ? { start: cursor - begun.length, choices } : undefined;
}
