import { z } from "zod";
import { assistantOf } from "../../../lib/assistants.ts";
import { timeZone } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { userToken } from "../../../lib/littledb.ts";
import { Refused } from "../../../lib/refused.ts";

export const POST = signedIn(async (request, person) => {
  // `assistant` is one that people share. Without it, the person talks with their own.
  const body = await read(request, z.object({ timeZone: timeZone.optional(), assistant: z.string().optional(), here: z.boolean().optional() }));
  const token = await userToken(person, { timeZone: body.timeZone, here: body.here, assistant: body.assistant === undefined ? undefined : assistantOf(person, body.assistant) });
  if (!token) throw new Refused(503, "The assistant is not connected to LittleDB.");
  return Response.json({ token }, { headers: { "cache-control": "no-store" } });
});
