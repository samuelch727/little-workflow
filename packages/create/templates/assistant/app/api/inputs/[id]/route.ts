import { describeInput } from "../../../../lib/arrivals.ts";
import { ownInput, stateOf } from "../../../../lib/data-inputs.ts";
import { signedIn } from "../../../../lib/guard.ts";

/** How it stands, for its card. With `?came` also what came, for the assistant. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) =>
  Response.json(new URL(request.url).searchParams.has("came") ? describeInput(person, id) : stateOf(ownInput(person, id))));
