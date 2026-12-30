// A message names a document by its address, as the assistant does in an answer. So both can be read back as the document.

export type Named = { id: string; name: string };
const id = "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}", line = new RegExp(`^\\[(.*?)\\]\\(/documents/(${id})\\)\\n*`, "u"), address = new RegExp(`/documents/(${id})(?![\\w-])`, "u");

/** The id in the address of a document. Undefined for any other address. */
export const documentIn = (href: string) => address.exec(href)?.[1];
/** The person's words, with the documents that go along in front of them. */
export function withDocuments(documents: Named[], words: string) {
  const links = documents.map(({ id, name }) => `[${name.replace(/[[\]\n]/gu, " ").trim()}](/documents/${id})`).join("\n");
  return [links, words].filter(Boolean).join("\n\n");
}
/** The same, read back. */
export function documentsIn(text: string): { documents: Named[]; words: string } {
  const documents: Named[] = [];
  for (let found; found = line.exec(text);) { documents.push({ name: found[1]!, id: found[2]! }); text = text.slice(found[0].length); }
  return { documents, words: text };
}
/** Two messages as one. Each document goes along once. */
export function both(first: string, second: string) {
  const [a, b] = [documentsIn(first), documentsIn(second)];
  return withDocuments([...a.documents, ...b.documents.filter(({ id }) => !a.documents.some(each => each.id === id))], [a.words, b.words].filter(Boolean).join("\n\n"));
}
