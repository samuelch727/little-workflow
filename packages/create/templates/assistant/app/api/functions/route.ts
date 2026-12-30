import { functionDraft } from "../../../agents/assistant/functions.ts";
import { writeFunction } from "../../../lib/functions.ts";
import { timeZone } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { readFor } from "../../../lib/sources.ts";

/** The assistant wrote a function for a page. The browser brings it here, where it is tried and kept. */
export const POST = signedIn(async (request, person) => Response.json(await writeFunction(person, await read(request, functionDraft.extend({ timeZone: timeZone.optional() })), readFor(person))));
