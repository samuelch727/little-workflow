import { z } from "zod";
import { writers } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { changeWriters, forgetNote } from "../../../lib/memory.ts";

const owner = z.discriminatedUnion("kind", [z.object({ kind: z.enum(["person", "team", "assistant"]), id: z.string() }), z.object({ kind: z.literal("company") })]);

/** Says who can update a team's memory. `lib/memory-access.ts` says who may. */
export const PATCH = signedIn(async (request, person) => {
  const change = await read(request, z.object({ team: z.string(), writers }));
  changeWriters(person, change.team, change.writers);
  return Response.json({});
});

/** Forgets one thing it remembers. */
export const DELETE = signedIn(async (request, person) => {
  const { owner: whose, note } = await read(request, z.object({ owner, note: z.string() }));
  await forgetNote(person, whose, note);
  return Response.json({});
});
