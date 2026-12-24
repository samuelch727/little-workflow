import { z } from "zod";
import { team } from "../../../lib/fields.ts";
import { adminOnly, read } from "../../../lib/guard.ts";
import { giveNotes } from "../../../lib/people.ts";

/** Says which notes a team reads. */
export const PATCH = adminOnly(async request => {
  const change = await read(request, z.object({ team, notes: team }));
  giveNotes(change.team, change.notes);
  return Response.json({});
});
