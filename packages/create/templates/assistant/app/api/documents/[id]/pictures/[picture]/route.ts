import { pictureOf } from "../../../../../../lib/documents.ts";
import { signedIn } from "../../../../../../lib/guard.ts";

/** A picture never changes, so a browser can keep it. */
export const GET = signedIn<{ id: string; picture: string }>(async (_request, person, { id, picture }) => {
  const { data, mediaType } = await pictureOf(person, id, picture);
  return new Response(data, { headers: { "content-type": mediaType, "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, max-age=86400" } });
});
