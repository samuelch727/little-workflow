import { findCalls } from "../../../../lib/built-apps/call.ts";
import { signedIn } from "../../../../lib/guard.ts";

/** What `find_app_calls` finds. */
export const GET = signedIn(async (request, person) => {
  const { searchParams } = new URL(request.url);
  return Response.json(findCalls(person, searchParams.get("query") ?? "", searchParams.get("app") ?? undefined));
});
