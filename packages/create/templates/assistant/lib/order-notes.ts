import world from "../agents/assistant/world/orders.json" with { type: "json" };
import { db } from "./db.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { orderNote } from "./schema.ts";

/**
 * Saves the note a person allowed. Only the person's click does this, and the assistant never can.
 * To write in your own system, replace the insert. Check here what this person may change.
 */
export function saveOrderNote(person: Person, { order, note }: { order: string; note: string }) {
  if (!world.orders.some(({ id }) => id === order)) throw new Refused(404, `There is no order ${order}.`);
  db().insert(orderNote).values({ order, note, person: person.id, at: new Date() }).run();
  return { saved: true };
}
