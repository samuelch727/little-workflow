import { eq } from "drizzle-orm";
import { z } from "zod";
import { allowInside } from "../../../../lib/built-apps/outside.ts";
import { db } from "../../../../lib/db.ts";
import { adminOnly, read } from "../../../../lib/guard.ts";
import { insideAddress } from "../../../../lib/schema.ts";

/** An admin lets apps be built with an address inside the company's network, or doesn't. */
export const POST = adminOnly(async (request, person) => {
  const { host, allow } = await read(request, z.object({ host: z.string(), allow: z.boolean() }));
  if (allow) allowInside(person, host);
  else db().delete(insideAddress).where(eq(insideAddress.host, host)).run();
  return Response.json({});
});
