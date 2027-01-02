import { toolContent, type ToolContentPart } from "@little-stack/littledb/agents/client";
import type { SavedPage } from "@little-ui/react/chat";
import type { DocumentKind } from "@/lib/document-kinds";
import { canvasOf, numbersIn, type Pages } from "./pages";

/** What the assistant asks to see, after the app found it: the file of a document, several photos, or an interface with its data. */
export type Sight = { name: string } & ({ kind: DocumentKind; file: Uint8Array } | { kind: "pictures"; pictures: { name: string; file: Uint8Array }[] } | { kind: "interface"; page?: string } & Pick<SavedPage, "source" | "data">);
export type Part = { pages?: string; sheet?: string; range?: string; phone?: boolean };

/** It draws one after the other, so that a computer which draws much at once stays quick for the person. */
let before: Promise<unknown> = Promise.resolve();
export function inTurn<Result>(work: () => Promise<Result>) {
  const now = before.then(() => whileSeen(work()));
  before = now.catch(() => {});
  return now;
}
export const look = (sight: Sight, part: Part) => inTurn(() => picturesOf(sight, part));

async function open(sight: Sight, { sheet, range, phone }: Part): Promise<Pages> {
  if (sight.kind === "interface") return (await import("./view")).viewPages(sight, { phone });
  if (sight.kind === "word") return (await import("./word")).wordPages(sight.file);
  if (sight.kind === "slides") return (await import("./slides")).slidePages(sight.file);
  if (sight.kind === "pdf") return (await import("./pdf")).pdfPages(sight.file);
  if (sight.kind === "sheet") return (await import("./sheet")).sheetPages(sight.file, { sheet, range });
  if (sight.kind === "markdown") return (await import("./markdown")).markdownPages(sight.file);
  if (sight.kind === "pictures") return { count: sight.pictures.length, name: number => sight.pictures[number - 1]!.name, page: number => canvasOf(blobOf(sight.pictures[number - 1]!.file), 1000) };
  return { count: 1, name: () => "The picture", page: () => canvasOf(blobOf(sight.file), 1400) };
}
const blobOf = (file: Uint8Array) => new Blob([file.slice()]);

/** What all the pictures of one answer weigh at most. More than that does not get to the model. */
export const mostBytes = 1_000_000;

async function picturesOf(sight: Sight, part: Part) {
  const pages = await open(sight, part);
  try {
    if (!pages.count) throw new Error(`${sight.name} could not be drawn. Go on without looking.`);
    const wanted = numbersIn(part.pages, pages.count), parts: ToolContentPart[] = [];
    let bytes = 0, left: number[] = [];
    for (const [at, number] of wanted.entries()) {
      const picture = await smallest(await pages.page(number));
      if (at > 0 && bytes + picture.size > mostBytes) { left = wanted.slice(at); break; }
      bytes += picture.size;
      parts.push({ type: "text", text: `${pages.name(number)}:` }, { type: "file", data: picture });
    }
    const said = [`${sight.name}: ${pages.count === 1 ? "all of it" : `${wanted.length - left.length} of ${pages.count}, numbered from 1`}.`, ...left.length ? [`No room was left for ${left.join(", ")}. Ask for ${left.length === 1 ? "it" : "them"} with \`pages\`.`] : [], ...pages.notes ?? []];
    return toolContent([{ type: "text", text: said.join("\n") }, ...parts]);
  } finally { pages.close?.(); }
}

/** Text is smaller as PNG, and photos and 3D scenes as JPEG. */
export async function smallest(canvas: HTMLCanvasElement) {
  const as = (type: string) => new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("The picture could not be made.")), type, 0.85));
  const [png, jpeg] = await Promise.all([as("image/png"), as("image/jpeg")]);
  return png.size <= jpeg.size * 1.2 ? png : jpeg;
}

/** A browser draws nothing in a tab that nobody sees. So this waits a little until the person is back. */
async function whileSeen<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined, change = () => {};
  const away = new Promise<never>((_, leave) => {
    change = () => {
      clearTimeout(timer);
      if (document.hidden) timer = setTimeout(() => leave(new Error("The person has another tab in front, and then their browser draws nothing. Go on without looking.")), 20_000);
    };
    document.addEventListener("visibilitychange", change);
    change();
  });
  try { return await Promise.race([work, away]); } finally { clearTimeout(timer); document.removeEventListener("visibilitychange", change); }
}
