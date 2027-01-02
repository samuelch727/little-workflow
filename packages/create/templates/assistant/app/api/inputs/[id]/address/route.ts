import { addressOf, renewAddress, switchOff } from "../../../../../lib/data-inputs.ts";
import { signedIn } from "../../../../../lib/guard.ts";

type Params = { id: string };

/** Where something outside sends to, such as a phone. Only its person's page asks for it, and never the assistant. */
export const GET = signedIn<Params>(async (_request, person, { id }) => Response.json(addressOf(person, id)));

export const POST = signedIn<Params>(async (_request, person, { id }) => Response.json(renewAddress(person, id)));

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  switchOff(person, id);
  return new Response(null, { status: 204 });
});
