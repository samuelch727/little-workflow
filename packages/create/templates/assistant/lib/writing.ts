import { parsePartialJson, type UIMessageChunk } from "ai";
import type { NewDocument } from "./office/checks.ts";
import type { Document } from "./documents.ts";
import { send } from "./send.ts";

type Made = { document: Document; errors?: string[]; problem?: string };
type Draft = {
  /** What the assistant wrote of the call so far. It is JSON that has no end yet. */
  text: string;
  /** What the app has of it. */
  sent: string;
  document?: Document;
  busy?: Promise<void>;
  /** The app didn't take a piece. It gets all of it at the end, and says then what is wrong. */
  failed?: boolean;
};

/** Where a paragraph or a slide can have ended. */
const ends = /\\n\s*\\n|\}/u;

/**
 * Puts a document into the app while the assistant still writes it. What it writes comes letter by letter, and the app
 * gets a paragraph, a table or a slide once it is whole. `begun` hears of each document as soon as it is there.
 */
export class Writing {
  #drafts = new Map<string, Draft>();
  #begun: (call: string, document: Document) => void;
  constructor(begun: (call: string, document: Document) => void) { this.#begun = begun; }

  /** Reads along. What comes in goes on as it is. */
  watch(stream: ReadableStream<UIMessageChunk>) {
    return stream.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform: (chunk, on) => {
        on.enqueue(chunk);
        if (chunk.type === "tool-input-start" && chunk.toolName === "make_document") this.#drafts.set(chunk.toolCallId, { text: "", sent: "" });
        if (chunk.type !== "tool-input-delta") return;
        const draft = this.#drafts.get(chunk.toolCallId);
        if (!draft) return;
        const from = Math.max(0, draft.text.length - 4);
        draft.text += chunk.inputTextDelta;
        if (ends.test(draft.text.slice(from))) this.#go(chunk.toolCallId, draft);
      },
    }));
  }

  /** One piece after the other. What gets finished meanwhile goes together. */
  #go(call: string, draft: Draft) {
    if (draft.busy || draft.failed) return;
    draft.busy = (async () => {
      const ready = await finishedOf(draft.text), body = JSON.stringify(ready);
      if (!ready || body === draft.sent) return false;
      const { document } = await send<Made>("POST", "/api/documents/new", { ...ready, call, writing: true });
      if (!draft.document) this.#begun(call, document);
      Object.assign(draft, { document, sent: body });
      return true;
    })().catch(() => { draft.failed = true; return false; }).then(more => {
      draft.busy = undefined;
      if (more) this.#go(call, draft);
    });
  }

  /** The answer ended. What comes back are the calls that the assistant didn't get to the end of. What it wrote so far stays. */
  leave() {
    const left = [...this.#drafts.keys()];
    this.#drafts.clear();
    return left;
  }

  /** The assistant wrote all of it. */
  async finish(call: string, input: object): Promise<Made> {
    const draft = this.#drafts.get(call);
    this.#drafts.delete(call);
    if (draft) { draft.failed = true; await draft.busy; }
    try {
      return await send<Made>("POST", "/api/documents/new", { ...input, call });
    } catch (error) {
      if (!draft?.document) throw error;
      // What is there stays, because the person sees it and may work in it already.
      return { document: draft.document, problem: `Most of it is there, but not its last part. ${(error as Error).message} Read it, and put in what is missing with change_document.` };
    }
  }
}

/** The part of a document that will not change any more. Undefined until there is one. */
export async function finishedOf(text: string): Promise<NewDocument | undefined> {
  const { value } = await parsePartialJson(text), { name, word, markdown, slides } = (value ?? {}) as Partial<NewDocument>;
  if (!name || !(word ?? markdown ?? slides)) return;
  if (slides) return slides.length > 1 ? { name, slides: slides.slice(0, -1) } : undefined;
  const { blocksOf } = await import("./office/markdown.ts");
  const whole = blocksOf(word ? word.markdown ?? "" : markdown!).slice(0, -1).join("");
  return whole.trim() ? { name, ...word ? { word: { markdown: whole } } : { markdown: whole } } : undefined;
}
