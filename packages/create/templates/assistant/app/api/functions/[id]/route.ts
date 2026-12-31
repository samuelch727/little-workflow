import { findFunction, mayRead } from "../../../../lib/functions.ts";
import { signedIn } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";
import { storeName } from "../../../../lib/stores.ts";

/** What the assistant wrote before, so it can change it. */
export const GET = signedIn<{ id: string }>(async (_request, person, { id }) => {
  const fn = findFunction(person, id);
  if (!fn) throw new Refused(404, `There is no function ${id}.`);
  if (!mayRead(person, fn)) throw new Refused(403, "Only the person whose assistant wrote this function can read it, because it runs for each person apart. Write a new one.");
  const { title, code, input, perPerson, wakes, schedule, store } = fn;
  return Response.json({ title, code, input: JSON.parse(input), perPerson, ...wakes && { wakes }, ...schedule && { schedule }, ...store && { store: storeName(store) } });
});
