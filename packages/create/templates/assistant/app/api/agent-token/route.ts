import { signedIn } from "../../../lib/guard.ts";
import { userToken } from "../../../lib/littledb.ts";
import { Refused } from "../../../lib/refused.ts";

export const POST = signedIn(async (_request, person) => {
  const token = await userToken(person);
  if (!token) throw new Refused(503, "The assistant is not connected to LittleDB.");
  return Response.json({ token }, { headers: { "cache-control": "no-store" } });
});
