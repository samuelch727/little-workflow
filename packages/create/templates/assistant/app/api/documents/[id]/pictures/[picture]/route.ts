import { findPicture, pictureOf } from "../../../../../../lib/documents.ts";
import { signedIn } from "../../../../../../lib/guard.ts";

/** A picture never changes, so a browser keeps it. It still asks each time, because the person may have signed out, or may not see it any more. */
export const GET = signedIn<{ id: string; picture: string }>(async (request, person, { id, picture }) => {
  const etag = `"${picture}"`, headers = { "cache-control": "private, no-cache", etag, "x-content-type-options": "nosniff", "content-security-policy": "sandbox" };
  if (request.headers.get("if-none-match")?.includes(etag)) {
    findPicture(person, id, picture);
    return new Response(null, { status: 304, headers });
  }
  const { data, mediaType } = await pictureOf(person, id, picture);
  return new Response(data, { headers: { ...headers, "content-type": mediaType } });
});
