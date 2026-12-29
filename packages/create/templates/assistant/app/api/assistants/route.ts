import { listColleagues, makeAssistant } from "../../../lib/assistants.ts";
import { assistantForm } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** Everyone a person can share an assistant with. */
export const GET = signedIn(async (_request, person) => Response.json(listColleagues(person)));

/** Anyone can make a shared assistant. To leave that to admins, use `adminOnly` here. */
export const POST = signedIn(async (request, person) => Response.json({ id: makeAssistant(person, await read(request, assistantForm)) }));
