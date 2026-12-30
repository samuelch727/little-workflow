import { z } from "zod";
import { bringBackDocument, changeDetails, deleteDocument, findDocument } from "../../../../lib/documents.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";
import { sharings } from "../../../../lib/roles.ts";

type Params = { id: string };
/** What a document is. Its file is at `/file`. */
export const GET = signedIn<Params>(async (_request, person, { id }) => {
  const document = findDocument(person, id);
  if (!document) throw new Refused(404, "This document is not here any more, or it is not shared with you.");
  return Response.json(document);
});

export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const change = await read(request, z.union([z.object({ bringBack: z.int() }), z.object({ name: z.string().trim().min(1).max(200), sharing: z.enum(sharings), open: z.boolean() }).partial()]));
  return Response.json("bringBack" in change ? await bringBackDocument(person, id, change.bringBack) : await changeDetails(person, id, change));
});

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  await deleteDocument(person, id);
  return new Response(null, { status: 204 });
});
