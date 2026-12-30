import { findFunction } from "../../../../lib/functions.ts";
import { signedIn } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";

/** What the assistant wrote before, so it can change it. */
export const GET = signedIn<{ id: string }>(async (_request, person, { id }) => {
  const fn = findFunction(person, id);
  if (!fn) throw new Refused(404, `There is no function ${id}.`);
  const { title, code, input, perPerson, wakes } = fn;
  return Response.json({ title, code, input: JSON.parse(input), perPerson, ...wakes && { wakes } });
});
