import { callsOf } from "../../../../../lib/apps.ts";
import { owner } from "../../../../../lib/fields.ts";
import { signedIn } from "../../../../../lib/guard.ts";
import { Refused } from "../../../../../lib/refused.ts";

/** What the assistant can do in this app. It asks the app, so the person has to be signed in there. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  const whose = owner.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!whose.success) throw new Refused(404, "This app is not here any more.");
  return Response.json({ calls: await callsOf(person, whose.data, id) });
});
