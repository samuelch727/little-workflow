import { eq } from "drizzle-orm";
import { db } from "./db.ts";
import { changeDocument, documentFrom, findDocument, makeDocument, mistakes, others, reading, rewrite, type Document } from "./documents.ts";
import type { NewDocument } from "./office/checks.ts";
import { blocksOf, readText, writeText } from "./office/markdown.ts";
import { moreSlides, type NewSlide } from "./office/slides.ts";
import { moreWord } from "./office/word.ts";
import { oneByOne } from "./one-by-one.ts";
import type { Viewer } from "./page-access.ts";
import { Refused } from "./refused.ts";
import { document } from "./schema.ts";

// A document that the assistant writes is there from its first paragraph. The rest comes in whole pieces, a paragraph, a
// table or a slide at a time, and never letter by letter, so that whoever reads or changes it is not disturbed.

/** The next pieces of a document wait for the ones before. */
const inOrder = oneByOne("documentDrafts");

/** What it can write piece by piece. The rest is there when it is finished. */
function piecesOf({ word, markdown, slides }: NewDocument): (string | NewSlide)[] | undefined {
  const text = word?.markdown ?? markdown;
  return text === undefined ? slides : blocksOf(text);
}

type Written = { document: Document; errors?: string[]; problem?: string };

/**
 * Makes the document of one call. `draft` is all that the assistant wrote so far, and while it is `writing` only what is
 * finished of that. A page that loads again sends the same once more, and then nothing is written twice.
 */
export function writeDocument(viewer: Viewer, call: string, draft: NewDocument, { writing = false } = {}): Promise<Written> {
  const id = documentFrom(viewer, `call:${call}`);
  return inOrder(id, () => reading(() => write(viewer, id, draft, writing)));
}

async function write(viewer: Viewer, id: string, draft: NewDocument, writing: boolean): Promise<Written> {
  const { name, word, markdown, slides, look, changes = [] } = draft, pieces = piecesOf(draft), there = findDocument(viewer, id);
  const keep = (written: number | null) => db().update(document).set({ written }).where(eq(document.id, id)).run();
  if (!there) {
    if (!writing) return makeDocument(viewer, draft, { assistant: true, id });
    const made = await makeDocument(viewer, { name, ...word ? { word: { markdown: word.markdown } } : slides ? { slides } : { markdown } }, { assistant: true, id });
    keep(pieces!.length);
    return made;
  }
  const { written } = db().select({ written: document.written }).from(document).where(eq(document.id, id)).get()!;
  if (written === null) return { document: there };
  const more = pieces?.slice(written) ?? [];
  if (more.length) {
    const { picture } = await others(viewer, more);
    await rewrite(viewer, id, data => {
      if (slides) return moreSlides(data, more as NewSlide[], picture);
      const text = more.join("");
      return word ? moreWord(data, text, { titled: /^\s*#\s/u.test(word.markdown) }) : writeText(`${readText(data).trimEnd()}\n\n${text}`);
    }, { assistant: true, apart: false });
    keep(pieces!.length);
  }
  if (writing) return { document: findDocument(viewer, id)! };
  keep(null);
  const last = [...word?.page ? [{ page: word.page }] : [], ...look ? [{ theme: look }] : [], ...changes];
  if (!last.length) { const made = findDocument(viewer, id)!; return { document: made, ...await mistakes(viewer, made) }; }
  // The words are there. So a last change that goes wrong is no reason to begin again.
  return changeDocument(viewer, id, last, { apart: false }).catch(error => {
    if (error instanceof Refused) return { document: findDocument(viewer, id)!, problem: `The document is there, without its last changes: ${error.message}` };
    throw error;
  });
}
