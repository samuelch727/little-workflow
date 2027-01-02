import { setImmediate } from "node:timers/promises";
import { findPage } from "./pages.ts";
import { activePerson } from "./people.ts";

// What the app looks at again and again while nobody asks for it: see `waking.ts` and `notices.ts`.

/** So many are looked at together. Each can start a program of its own for each function of its page. */
const most = 8;

/** Begins a round each `pace` milliseconds, but never while the last one still goes on. */
export function keepDoing(round: () => Promise<void>, pace: number) {
  let going = false;
  return setInterval(async () => {
    if (going) return;
    going = true;
    await round().catch(error => console.error("The app could not look at its pages.", error));
    going = false;
  }, pace);
}

/** A page as a person may open it at this moment. Undefined when they can't, or when they are blocked. */
export function pageFor(who: string, id: string) {
  const person = activePerson(who);
  const page = person && findPage(person, id);
  return page && { person, page };
}

/** One round. What goes wrong with one is no matter for the others. */
export async function lookAtEach<One>(all: One[], look: (one: One) => Promise<void>) {
  const left = all.values();
  await Promise.all(Array.from({ length: most }, async () => {
    for (const one of left) {
      await look(one).catch(error => console.error("The app could not look at a page for somebody.", error));
      // The app answers other requests in between.
      await setImmediate();
    }
  }));
}
