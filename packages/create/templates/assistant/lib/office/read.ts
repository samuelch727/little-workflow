import { endingOf, notHere, documentKind } from "../document-kinds.ts";
import { Unreadable } from "./unreadable.ts";

/** What a file says. `scan` means that there are pages or pictures in it that only somebody who looks at them can read. */
export type Words = { text: string; scan?: true; problem?: string };

/** Reads the words of any file, as far as they are there. It runs inside the assistant too, so each kind is loaded when a file needs it. */
export async function wordsIn(name: string, data: Uint8Array): Promise<Words> {
  try {
    const kind = documentKind(name);
    if (kind === "picture" || /^(?:webp|bmp|heic|tiff?)$/u.test(endingOf(name))) return { text: "", scan: true };
    if (kind === "pdf") {
      const { onlyPicture, pdfText } = await import("./pdf.ts");
      const text = await pdfText(data, { most: Infinity });
      return { text, ...text.includes(onlyPicture) && { scan: true } };
    }
    if (kind === "word") return { text: (await import("./word.ts")).wordMarkdown(data) };
    if (kind === "slides") return { text: (await import("./slides.ts")).slidesText(data) };
    if (kind === "sheet") return { text: (await import("./sheet.ts")).savedCells(data) };
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/\r\n?/gu, "\n") };
  } catch (error) {
    if (error instanceof Unreadable) return { text: "", problem: error.message };
    return { text: "", problem: notHere(name)?.replace(", then add it again", "") ?? "This file can't be read." };
  }
}
