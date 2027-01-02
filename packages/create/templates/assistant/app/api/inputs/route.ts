import { inputDraft } from "../../../agents/assistant/inputs.ts";
import { listInputs, makeInput } from "../../../lib/data-inputs.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** The person's inputs, for their assistant. */
export const GET = signedIn(async (_request, person) => Response.json({ inputs: listInputs(person) }));

/** The assistant makes one, or changes what it says. */
export const POST = signedIn(async (request, person) => Response.json(makeInput(person, await read(request, inputDraft))));
