import { randomUUID } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import { hashOf } from "./built-apps/seal.ts";
import { cameInto, ownInput, stateOf, takerOf, waitingIn, type Row } from "./data-inputs.ts";
import { db } from "./db.ts";
import { receive, saveInTurn, shortened } from "./functions.ts";
import type { Viewer } from "./page-access.ts";
import { activePerson } from "./people.ts";
import { Refused } from "./refused.ts";
import { arrival, dataInput } from "./schema.ts";
import { inTurn } from "./stores.ts";

// What something outside sends, such as a phone after each payment. The function of the person's page takes it, and no
// model has a part in that. Whoever has the address can add to that one page, and reads nothing: the answer never says what is in it.

/** In milliseconds. A phone that had no connection sends the same again, and not after so long. */
const remembered = 30 * 24 * 60 * 60_000;

/** Whose address this is. */
export function inputWith(key: string) {
  const input = db().select().from(dataInput).where(eq(dataInput.key, hashOf(key))).get();
  if (!input || !activePerson(input.person)) throw new Refused(401, "This address doesn't work any more. Make a new one.");
  return input;
}

/** It is written down first, so nothing that goes wrong later loses it. Says whether a page has it, and whether there is one. */
export async function arrive(input: Row, what: Record<string, unknown>) {
  const at = new Date(), here = eq(arrival.input, input.id);
  // Two that are the same are one that was sent twice, when they say their moment. Else they are two equal coffees.
  const sent = "at" in what || "id" in what ? hashOf(JSON.stringify(what)) : randomUUID();
  db().insert(arrival).values({ input: input.id, sent, at, what }).onConflictDoNothing().run();
  db().delete(arrival).where(and(here, eq(arrival.taken, true), lt(arrival.at, new Date(at.getTime() - remembered)))).run();
  const { page } = await takeWhatWaits(input);
  return { page, taken: db().select({ taken: arrival.taken }).from(arrival).where(and(here, eq(arrival.sent, sent))).get()?.taken ?? false };
}

/** Gives what waits to the page that takes it, one after the other. What its function couldn't read comes to the next function, or to the same one `again`. */
export const takeWhatWaits = (input: Row, again = false) => inTurn(input.id, async () => {
  const person = activePerson(input.person), fn = takerOf(input)?.fn;
  if (!person || !fn?.store) return { page: false };
  await saveInTurn(fn.store, async () => {
    for (const { sent, at, what, refusedBy } of waitingIn(input.id)) {
      if (refusedBy === fn.id && !again) continue;
      const set = await receive(fn, what, at, person).then(() => ({ taken: true, refusedBy: null, problem: null }), (error: Error) => ({ refusedBy: fn.id, problem: error.message }));
      db().update(arrival).set(set).where(and(eq(arrival.input, input.id), eq(arrival.sent, sent))).run();
    }
  });
  return { page: true };
});

/** What came into it, for the assistant, the newest first. */
export function describeInput(person: Viewer, id: string) {
  const input = ownInput(person, id), { last, ...state } = stateOf(input);
  return { ...state, arrived: cameInto(id).reverse().map(({ at, what, taken, problem }) => ({ at: at.toISOString(), what: shortened(what), ...!taken && { waits: true }, ...problem !== null && { problem } })) };
}
