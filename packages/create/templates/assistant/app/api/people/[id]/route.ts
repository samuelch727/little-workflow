import { z } from "zod";
import { role, team } from "../../../../lib/fields.ts";
import { adminOnly, read } from "../../../../lib/guard.ts";
import { changePerson, removePerson } from "../../../../lib/people.ts";
import { Refused } from "../../../../lib/refused.ts";

type Params = { id: string };

/** An admin cannot lock themselves out, so there is always one left. */
function notYourself(id: string, person: { id: string }) {
  if (id === person.id) throw new Refused(409, "Ask another admin to change your own account.");
}

export const PATCH = adminOnly<Params>(async (request, person, { id }) => {
  notYourself(id, person);
  await changePerson(id, await read(request, z.object({ role, team, blocked: z.boolean(), builds: z.boolean() }).partial()), request.headers);
  return Response.json({});
});

/** `removed: false` means LittleDB has not deleted everything yet. The page offers to try again. */
export const DELETE = adminOnly<Params>(async (request, person, { id }) => {
  notYourself(id, person);
  return Response.json({ removed: await removePerson(id, request.headers) });
});
