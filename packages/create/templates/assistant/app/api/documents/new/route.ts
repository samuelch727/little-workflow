import { z } from "zod";
import { writeDocument } from "../../../../lib/document-drafts.ts";
import { makeDocument, reading } from "../../../../lib/documents.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { checkedDocument } from "../../../../lib/office/checks.ts";

/** Makes a document from nothing, from words, or from another one. `call` is the assistant's, and with `writing` there is more to come. */
export const POST = signedIn(async (request, person) => {
  const { call, writing, ...rest } = await read(request, z.looseObject({ call: z.string().optional(), writing: z.boolean().optional() }));
  const draft = await reading(() => checkedDocument(rest));
  return Response.json(call === undefined ? await makeDocument(person, draft) : await writeDocument(person, call, draft, { writing }), { status: 201 });
});
