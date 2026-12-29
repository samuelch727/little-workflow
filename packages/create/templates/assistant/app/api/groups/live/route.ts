import { listen } from "../../../../lib/group-live.ts";
import { groupsOf } from "../../../../lib/groups.ts";
import { signedIn } from "../../../../lib/guard.ts";
import { personFrom } from "../../../../lib/people.ts";

/** One request that stays open. What happens in this person's group chats comes through it, first of all the list of them. */
export const GET = signedIn(async (request, person) => new Response(
  listen(person.id, () => ({ kind: "groups", groups: groupsOf(person) }), async () => await personFrom(request.headers) !== null, request.signal),
  { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } },
));
