import { mostBytes } from "../../../lib/document-kinds.ts";
import { listDocuments, uploadDocument } from "../../../lib/documents.ts";
import { signedIn } from "../../../lib/guard.ts";
import { Refused } from "../../../lib/refused.ts";

/** The documents this person may open. `?search=` is for words in them. */
export const GET = signedIn(async (request, person) => Response.json(listDocuments(person, new URL(request.url).searchParams.get("search") ?? "")));

/** Keeps a file. The body is the file, and `?name=` what it is called. With `?source=`, such as a file of a message, it is kept once. */
export const POST = signedIn(async (request, person) => {
  const { searchParams } = new URL(request.url), name = searchParams.get("name");
  if (!name) throw new Refused(400, "The file needs a name.");
  if (Number(request.headers.get("content-length")) > mostBytes) throw new Refused(413, `It is too large. A document can have ${mostBytes / 1_000_000} MB.`);
  return Response.json(await uploadDocument(person, name, new Uint8Array(await request.arrayBuffer()), searchParams.get("source") ?? undefined), { status: 201 });
});
