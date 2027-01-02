import { connectProgram, disconnectProgram } from "../../../../../lib/databases.ts";
import { signedIn } from "../../../../../lib/guard.ts";

type Params = { id: string };

/** A login for another program, which only reads. Only the owner gets one, and only here. */
export const POST = signedIn<Params>(async (_request, person, { id }) => Response.json(await connectProgram(person, id)));

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  await disconnectProgram(person, id);
  return new Response(null, { status: 204 });
});
