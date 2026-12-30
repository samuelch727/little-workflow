import { z } from "zod";
import { changeDocument, readDocument } from "../../../../../lib/documents.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";

type Params = { id: string };
/** The document in words, for the assistant. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const { from, to, slide, ...part } = Object.fromEntries(new URL(request.url).searchParams) as Record<string, string>;
  const number = (text?: string) => Number(text) || undefined;
  return Response.json(await readDocument(person, id, { ...part, from: number(from), to: number(to), slide: number(slide) }));
});

/** What the assistant changes in it, all or nothing. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const { changes } = await read(request, z.object({ changes: z.array(z.record(z.string(), z.json())).min(1) }));
  return Response.json(await changeDocument(person, id, changes));
});
