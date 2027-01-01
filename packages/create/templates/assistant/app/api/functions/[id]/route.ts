import { readFunction } from "../../../../lib/functions.ts";
import { signedIn } from "../../../../lib/guard.ts";

/** What the assistant wrote before, so it can change it. */
export const GET = signedIn<{ id: string }>(async (_request, person, { id }) => Response.json(readFunction(person, id)));
