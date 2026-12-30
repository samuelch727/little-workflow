import { endingOf, mostBytes, notHere } from "./document-kinds.ts";
import type { Document } from "./documents.ts";
import { asPicture } from "./pictures.ts";

/** Keeps a file as a document of this person. What comes from one `source`, such as a file of a message, is kept once. */
export async function upload(given: File, source?: string): Promise<Document> {
  const file = ["webp", "bmp"].includes(endingOf(given.name)) ? await asPicture(given) : given, no = notHere(file.name);
  if (no) throw new Error(no);
  if (file.size > mostBytes) throw new Error(`It is too large. A document can have ${mostBytes / 1_000_000} MB.`);
  const response = await fetch(`/api/documents?${new URLSearchParams({ name: file.name, ...source && { source } })}`, { method: "POST", body: file }).catch(() => { throw new Error("The app did not answer. Check your connection and try again."); });
  const answer = await response.json().catch(() => null) as Document & { message?: string } | null;
  if (!response.ok || !answer) throw new Error(answer?.message ?? "Something went wrong. Try again.");
  return answer;
}
