import { UIDataError } from "@little-ui/ai-sdk";
import { findFunction, lastPlanned, runFunction, runPlanned, saysNow } from "./functions.ts";
import type { Page } from "./pages.ts";
import type { Person } from "./people.ts";
import { isDue } from "./schedules.ts";
import { readFor } from "./sources.ts";

// What a page has to say while nobody looks at it: to a person's assistant (`waking.ts`) or on their devices (`notices.ts`).

/** `at` is there when the function runs at a time of day. What it says then is news each time, also when it is the same. */
type Found<What> = { when: string; found: What; at?: Date };

/**
 * What the functions of a page say now to one person. Empty when all is well. Undefined when one of them failed, because
 * then nobody knows. When a server that is off is something to hear of, the function says so itself. `since` is when the
 * person heard last or switched it on.
 */
export async function foundIn<To extends "wake" | "notify">(person: Person, page: Page, to: To, since: Date | null): Promise<Found<NonNullable<ReturnType<typeof saysNow>[To]>>[] | undefined> {
  const found = await Promise.all(page.runs.map(async run => {
    const about = to === "wake" ? run.wakes : run.notifies;
    const fn = about && findFunction(person, run.id);
    if (!fn) return [];
    let says: Pick<ReturnType<typeof saysNow>, To> | undefined, at: Date | undefined;
    // One with a schedule runs only by that. `schedules.ts` does it, for one that runs for each person apart only as the
    // page's owner. For the others it runs here, at the same time of day, or each time when it has none.
    const apart = fn.perPerson && !page.owner.me;
    if (fn.schedule && (!apart || "at" in fn.schedule)) {
      if (page.paused) return [];
      const before = Math.max(lastPlanned(fn, person.id)?.plannedAt?.getTime() ?? 0, since?.getTime() ?? 0);
      if (apart && isDue(fn.schedule, before ? new Date(before) : null, new Date())) await runPlanned(fn, person, readFor(person));
      const last = lastPlanned(fn, person.id);
      if (last && last.error !== null) throw new UIDataError(last.error, 502);
      says = last;
      if ("at" in fn.schedule) at = last?.plannedAt ?? undefined;
    } else says = saysNow((await runFunction(fn, JSON.parse(fn.input), person, readFor(person))).answer);
    const now = says?.[to];
    return now ? [{ when: about!.when, found: now, at }] : [];
  })).catch(error => { if (!(error instanceof UIDataError)) throw error; });
  return found?.flat();
}
