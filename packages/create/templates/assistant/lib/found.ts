import { UIDataError } from "@little-ui/ai-sdk";
import { findFunction, lastPlanned, runFunction, runPlanned, saysNow } from "./functions.ts";
import type { Page } from "./pages.ts";
import type { Person } from "./people.ts";
import { isDue } from "./schedules.ts";
import { readFor } from "./sources.ts";

// What a page has to say while nobody looks at it: to a person's assistant (`waking.ts`) or on their devices (`notices.ts`).

/**
 * What one function says. `found` is null when all is well, and undefined when the function failed, because then nobody
 * knows. When a server that is off is something to hear of, the function says so itself. `at` is there when it runs at a
 * time of day. What it says then is news each time, also when it is the same.
 */
type Found<What> = { id: string; when: string; found: What | null | undefined; at?: Date };

/** What the functions of a page say now to one person. `since` is when the person heard last or switched it on. */
export async function foundIn<To extends "wake" | "notify">(person: Person, page: Page, to: To, since: Date | null): Promise<Found<NonNullable<ReturnType<typeof saysNow>[To]>>[]> {
  const found = await Promise.all(page.runs.map(async run => {
    const about = to === "wake" ? run.wakes : run.notifies;
    const fn = about && findFunction(person, run.id);
    if (!fn) return [];
    const { id } = run, { when } = about;
    // One with a schedule runs only by that. `schedules.ts` does it, for one that runs for each person apart only as the
    // page's owner. For the others it runs here, at the same time of day, or each time when it has none.
    const apart = fn.perPerson && !page.owner.me;
    if (fn.schedule && (!apart || "at" in fn.schedule)) {
      if (page.paused) return [{ id, when, found: null }];
      const before = Math.max(lastPlanned(fn, person.id)?.plannedAt?.getTime() ?? 0, since?.getTime() ?? 0);
      if (apart && isDue(fn.schedule, before ? new Date(before) : null, new Date())) await runPlanned(fn, person, readFor(person));
      const last = lastPlanned(fn, person.id);
      if (last && last.error !== null) return [{ id, when, found: undefined }];
      return [{ id, when, found: last?.[to] || null, at: "at" in fn.schedule && last?.plannedAt || undefined }];
    }
    try {
      return [{ id, when, found: saysNow((await runFunction(fn, JSON.parse(fn.input), person, readFor(person))).answer)[to] || null }];
    } catch (error) {
      if (!(error instanceof UIDataError)) throw error;
      return [{ id, when, found: undefined }];
    }
  }));
  return found.flat() as Found<NonNullable<ReturnType<typeof saysNow>[To]>>[];
}
