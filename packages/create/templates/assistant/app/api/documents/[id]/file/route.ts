import { downloadOf, fileOf, replaceDocument } from "../../../../../lib/documents.ts";
import { signedIn } from "../../../../../lib/guard.ts";
import { Refused } from "../../../../../lib/refused.ts";

type Params = { id: string };
const number = (request: Request, name: string) => Number(new URL(request.url).searchParams.get(name)) || undefined;

/** The file, in its newest version or with `?version=3` in an earlier one. `?download` is for a person who takes it along. It is never shown as a page of this app, because anybody can have written it. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const wanted = number(request, "version"), read = new URL(request.url).searchParams.has("download") ? downloadOf : fileOf;
  const { document: { name, version }, data, mediaType } = await read(person, id, wanted);
  return new Response(data, { headers: {
    "content-type": mediaType, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store", "x-version": String(wanted ?? version),
  } });
});

/** Saves what the person changed. `?from=` is the version that they had. */
export const PUT = signedIn<Params>(async (request, person, { id }) => {
  const from = number(request, "from");
  if (!from) throw new Refused(400, "Say with `from` which version this was.");
  return Response.json(await replaceDocument(person, id, new Uint8Array(await request.arrayBuffer()), from));
});
