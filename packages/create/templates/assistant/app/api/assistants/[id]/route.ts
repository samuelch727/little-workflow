import { z } from "zod";
import { changeAssistant, deleteAssistant, leaveAssistant, newsFrom } from "../../../../lib/assistants.ts";
import { assistantForm } from "../../../../lib/fields.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { assistantNotes } from "../../../../lib/memory.ts";

type Params = { id: string };

/** What it knows. `part` is null when the app has no key that can open the memory. */
export const GET = signedIn<Params>(async (_request, person, { id }) => Response.json({ part: await assistantNotes(person, id) }));

/** The person looks at it, or is leaving after they talked with it. The answer has what others taught it since the last time. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const { leaving } = await read(request, z.object({ leaving: z.boolean() }));
  return Response.json({ news: await newsFrom(person, id, leaving) });
});

export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  await changeAssistant(person, id, await read(request, assistantForm));
  return Response.json({});
});

/** Deletes it for everyone, or only takes this person off its list. */
export const DELETE = signedIn<Params>(async (request, person, { id }) => {
  const { leave } = await read(request, z.object({ leave: z.boolean() }));
  await (leave ? leaveAssistant : deleteAssistant)(person, id);
  return Response.json({});
});
