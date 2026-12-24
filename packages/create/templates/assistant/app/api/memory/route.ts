import { z } from "zod";
import { read, signedIn } from "../../../lib/guard.ts";
import { forgetNote } from "../../../lib/memory.ts";

const owner = z.discriminatedUnion("kind", [z.object({ kind: z.enum(["person", "team"]), id: z.string() }), z.object({ kind: z.literal("company") })]);

/** Forgets one note. `lib/memory-access.ts` says who may. */
export const DELETE = signedIn(async (request, person) => {
  const { owner: whose, note } = await read(request, z.object({ owner, note: z.string() }));
  await forgetNote(person, whose, note);
  return Response.json({});
});
