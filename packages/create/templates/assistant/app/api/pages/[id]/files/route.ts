import { signedIn } from "../../../../../lib/guard.ts";
import { uploadsOf, zipOfUploads } from "../../../../../lib/page-files.ts";

/** Everything that people put into a page, for its owner. With `?download` all of it in one file. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  if (!new URL(request.url).searchParams.has("download")) return Response.json(await uploadsOf(person, id));
  const { name, data } = await zipOfUploads(person, id);
  return new Response(data, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "x-content-type-options": "nosniff", "cache-control": "private, no-store" } });
});
