import { z } from "zod";
import { read, signedIn } from "../../../lib/guard.ts";
import { userToken } from "../../../lib/littledb.ts";
import { Refused } from "../../../lib/refused.ts";

/** A name such as Europe/Paris. The assistant reads it, so nothing else gets through. */
const timeZone = z.string().refine(name => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
}, "That is not a time zone.");

export const POST = signedIn(async (request, person) => {
  const body = await read(request, z.object({ timeZone: timeZone.optional() }));
  const token = await userToken(person, body.timeZone);
  if (!token) throw new Refused(503, "The assistant is not connected to LittleDB.");
  return Response.json({ token }, { headers: { "cache-control": "no-store" } });
});
