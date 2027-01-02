import { readFunction } from "../../../../lib/functions.ts";
import { signedIn } from "../../../../lib/guard.ts";
import { readFor } from "../../../../lib/sources.ts";

/** What the assistant wrote before, so it can change it, and what that answers this person now. With `?input=…` it answers that. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  const input = new URL(request.url).searchParams.get("input");
  return Response.json(await readFunction(person, id, readFor(person), input === null ? undefined : JSON.parse(input)));
});
