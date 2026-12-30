import { addPicture } from "../../../../../lib/documents.ts";
import { signedIn } from "../../../../../lib/guard.ts";

/** Keeps a picture for a markdown document. The body is the picture, and the answer the address to write into the document. */
export const POST = signedIn<{ id: string }>(async (request, person, { id }) =>
  Response.json({ address: await addPicture(person, id, new Uint8Array(await request.arrayBuffer())) }, { status: 201 }));
