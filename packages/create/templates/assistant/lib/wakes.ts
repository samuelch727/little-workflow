import { eq } from "drizzle-orm";
import { db } from "./db.ts";
import { findPage, type Page } from "./pages.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { pageWake } from "./schema.ts";

// A page can wake a person's assistant when its function finds something. It is off until that person switches it on,
// because each time costs a turn of the model. `waking.ts` does it.

/** What stands in Watching. */
export type Wake = { page: string; title: string; when: string; on: boolean };

/** The pages that this person let wake their assistant, also those they switched off again. */
export function wakesOf(person: Person): Wake[] {
  return db().select().from(pageWake).where(eq(pageWake.person, person.id)).all().flatMap(({ page: id, on }) => {
    const page = findPage(person, id);
    const when = page && whenOf(page);
    return page && when ? { page: id, title: page.title, when, on } : [];
  });
}

const whenOf = ({ runs }: Page) => runs.flatMap(({ wakes }) => wakes?.when ?? []).join(", or ");

export function letWake(person: Person, id: string, on: boolean, timeZone?: string) {
  const page = findPage(person, id);
  if (!page) throw new Refused(404, "This page is not here any more.");
  if (on && !whenOf(page)) throw new Refused(409, "Nothing on this page wakes anybody.");
  const set = { on, told: false, ...timeZone && { timeZone } };
  db().insert(pageWake).values({ person: person.id, page: id, ...set }).onConflictDoUpdate({ target: [pageWake.person, pageWake.page], set }).run();
}
