import { takeWhatWaits } from "../../../../../lib/arrivals.ts";
import { ownInput, stateOf } from "../../../../../lib/data-inputs.ts";
import { signedIn } from "../../../../../lib/guard.ts";

/** Gives the page once more what it couldn't read. */
export const POST = signedIn<{ id: string }>(async (_request, person, { id }) => {
  await takeWhatWaits(ownInput(person, id), true);
  return Response.json(stateOf(ownInput(person, id)));
});
