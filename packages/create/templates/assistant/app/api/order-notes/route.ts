import { z } from "zod";
import world from "../../../agents/assistant/world/orders.json" with { type: "json" };
import { db } from "../../../lib/db.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { Refused } from "../../../lib/refused.ts";
import { orderNote } from "../../../lib/schema.ts";

/**
 * Saves the note a person allowed. The page calls this after Allow, and the assistant never can.
 * To write in your own system, replace the insert. Check here what this person may change.
 */
export const POST = signedIn(async (request, person) => {
  const { order, note } = await read(request, z.object({ order: z.string(), note: z.string().trim().min(1).max(2000) }));
  if (!world.orders.some(({ id }) => id === order)) throw new Refused(404, `There is no order ${order}.`);
  db().insert(orderNote).values({ order, note, person: person.id, at: new Date() }).run();
  return Response.json({ saved: true });
});
