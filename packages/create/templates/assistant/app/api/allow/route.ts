import { z } from "zod";
import { allow } from "../../../lib/allow.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** The page calls this after Allow. In a group chat the app writes it itself: see `decide` in `lib/group-answers.ts`. */
export const POST = signedIn(async (request, person) => {
  const { tool, input } = await read(request, z.object({ tool: z.string(), input: z.unknown() }));
  return Response.json(await allow(person, tool, input));
});
