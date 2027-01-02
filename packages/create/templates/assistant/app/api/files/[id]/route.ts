import { mostBytes } from "../../../../lib/document-kinds.ts";
import { bytesOf, signedIn } from "../../../../lib/guard.ts";
import { openFile, putFile } from "../../../../lib/page-files.ts";

type Params = { id: string };

/** A photo or another file that somebody put into a page. The app looks each time whether this person may open it, and the browser only keeps what is in it. A picture can stand in a page. Everything else is only for taking along, because anybody can have written it. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const { name, type, bytes } = await openFile(person, id), isShown = type.startsWith("image/") && !new URL(request.url).searchParams.has("download");
  const headers = {
    "content-type": type, "content-disposition": `${isShown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`, etag: `"${id}"`,
    "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-cache",
  };
  return request.headers.get("if-none-match") === headers.etag ? new Response(null, { status: 304, headers }) : new Response(await bytes(), { headers });
});

/** Keeps what somebody picked in a form. The body is the file, `?name=` what it is called, and `?page=` the page with the form. */
export const PUT = signedIn<Params>(async (request, person, { id }) => {
  const { searchParams } = new URL(request.url);
  return Response.json(await putFile(person, id, { page: searchParams.get("page") ?? "", name: searchParams.get("name") ?? "" }, () => bytesOf(request, mostBytes)), { status: 201 });
});
