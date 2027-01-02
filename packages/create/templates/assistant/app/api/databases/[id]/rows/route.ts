import { rowsOf } from "../../../../../lib/databases.ts";
import { signedIn } from "../../../../../lib/guard.ts";

/** Some rows of a table: `?table=`, with the words of `?search=` in them, and after the first `?from=`. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  const { searchParams } = new URL(request.url);
  return Response.json(await rowsOf(person, id, { table: searchParams.get("table") ?? "", search: searchParams.get("search") ?? "", from: Number(searchParams.get("from")) || 0 }));
});
