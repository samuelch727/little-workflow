import { historyOf } from "../../../../../lib/databases.ts";
import { signedIn } from "../../../../../lib/guard.ts";

/** Who changed what: with the words of `?search=` in it, and older than `?before=`. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  const { searchParams } = new URL(request.url);
  return Response.json(await historyOf(person, id, { search: searchParams.get("search") ?? "", before: Number(searchParams.get("before")) || undefined }));
});
