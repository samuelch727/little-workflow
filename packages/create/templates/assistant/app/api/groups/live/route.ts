import { hasPage, listen } from "../../../../lib/group-live.ts";
import { groupsOf } from "../../../../lib/groups.ts";
import { signedIn } from "../../../../lib/guard.ts";
import { personFrom } from "../../../../lib/people.ts";
import { leaveRooms } from "../../../../lib/rooms.ts";

/**
 * One request that stays open. What happens in this person's group chats comes through it, first of all the list of them.
 * With `?page=` what happens in the documents that this page has open comes through it too.
 */
export const GET = signedIn(async (request, person) => {
  const page = new URL(request.url).searchParams.get("page") ?? undefined;
  return new Response(listen({
    person: person.id, page, closed: request.signal,
    first: () => ({ kind: "groups", groups: groupsOf(person) }),
    mayStay: async () => await personFrom(request.headers) !== null,
    // After a cut line the page may be back before the old request ends.
    left: () => { if (page && !hasPage(person.id, page)) leaveRooms(person.id, page); },
  }), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } });
});
