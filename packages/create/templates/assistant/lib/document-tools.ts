import { documentIn } from "./document-links.ts";
import type { Document, Part } from "./documents.ts";
import { fileIds } from "./page-file-refs.ts";

type Changed = { document: Document; errors?: string[]; problem?: string };

/** Where the documents are. The person's page reaches them through the app's routes, and the app itself does without. */
export type Documents = {
  find: (words: string) => Promise<Document[]>;
  read: (id: string, part: Part) => Promise<object>;
  /** `call` names the document while the assistant still writes it. */
  make: (draft: object, call: string) => Promise<Changed>;
  change: (id: string, changes: object[]) => Promise<Changed>;
};

/** What the assistant hears of a document that it made or changed. */
export const changed = ({ document: { id, name, version }, ...more }: Changed) => ({ document: id, name, version, link: `/documents/${id}`, ...more });

/** What it hears of an answer from a database, which can be a workbook. */
export const answered = ({ document, ...answer }: { document?: Document }) => document ? changed({ document, ...answer }) : answer;

/** What the assistant does with documents, always as one person. So it reaches only what they may open. */
export function documentCalls({ find, read, make, change }: Documents) {
  const idIn = (document: string) => fileIds(document)[0] ?? documentIn(`/documents/${document}`) ?? documentIn(document) ?? document;
  return {
    find_documents: async ({ words = "" }: { words?: string }) => {
      const found = await find(words);
      return { documents: found.slice(0, 40).map(({ id, name, updatedAt, by, owner, mayChange }) => ({ document: id, name, changed: updatedAt, by, ...!owner.me && { owner: owner.name, mayChange } })), ...found.length > 40 && { more: found.length - 40 } };
    },
    read_document: ({ document, ...part }: { document: string } & Part) => read(idIn(document), part),
    make_document: async (draft: object, { toolCallId }: { toolCallId: string }) => changed(await make(draft, toolCallId)),
    change_document: async ({ document, changes }: { document: string; changes: object[] }) => changed(await change(idIn(document), changes)),
  };
}
