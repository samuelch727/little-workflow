import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Schedule } from "../agents/assistant/functions.ts";
import { functionsIn } from "../agents/assistant/live.ts";
import { db } from "./db.ts";
import { lastPlanned, runPlanned } from "./functions.ts";
import { tidyFiles } from "./page-files.ts";
import { activePerson } from "./people.ts";
import { page, pageFunction, pageVersion } from "./schema.ts";
import { readFor } from "./sources.ts";
import { keepCopies } from "./stores.ts";

// The functions of a page that run by themselves, also when nobody has the page open and nobody is signed in. They run
// in this app, so not while it is off. What was missed then runs once when it starts again.

/** In milliseconds. How often it looks what is due. */
const pace = 5000;
/** So many run at once, and the others wait. Each is a program of its own. */
const most = 8;

/** In milliseconds. How often it looks which database needs its copy of the day. */
const copyPace = 300_000;
/** In milliseconds. How often it looks which files of the pages nobody needs any more. */
const tidyPace = 86_400_000;

const shared = globalThis as { planning?: ReturnType<typeof setInterval>; copying?: Promise<void>; tidied?: number };
/** What runs, and what waits for its turn. */
const going = new Map<string, Promise<void>>();
const waiting: (() => void)[] = [];
let free = most;

async function inTurn(run: () => Promise<void>) {
  if (free) free--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  await run().finally(() => { const next = waiting.shift(); if (next) next(); else free++; });
}

/** `instrumentation.ts` calls this once, when the app starts. */
export function keepRunning() {
  if (shared.planning) return;
  shared.planning = setInterval(() => void runDue().catch(error => console.error("The functions with a schedule could not run.", error)), pace);
  setInterval(() => shared.copying ??= lookAfter().finally(() => { shared.copying = undefined; }), copyPace);
}

async function lookAfter() {
  await keepCopies().catch(error => console.error("The databases could not be copied.", error));
  if (Date.now() - (shared.tidied ?? 0) < tidyPace) return;
  shared.tidied = Date.now();
  await tidyFiles().catch(error => console.error("The files of the pages could not be tidied.", error));
}

/** Runs what is due. A page that was deleted or stopped has nothing due, and neither has one of a blocked person. */
export async function runDue(now = new Date()) {
  const planned = db().select().from(pageFunction).where(isNotNull(pageFunction.schedule)).all();
  if (!planned.length) return;
  const pages = db().select({ owner: page.owner, source: pageVersion.source }).from(page).innerJoin(pageVersion, eq(pageVersion.page, page.id))
    .where(and(eq(page.paused, false), sql`${pageVersion.version} = (select max(version) from page_version where page = ${page.id})`)).all();
  for (const { owner, source } of pages) {
    const person = activePerson(owner);
    if (!person) continue;
    for (const id of functionsIn(source)) {
      const fn = planned.find(fn => fn.id === id);
      // One that stands in several pages runs once, or once for each person when it runs for them apart.
      const name = fn?.perPerson ? `${id} ${owner}` : id;
      // Only runs for its writer are kept in its database, so one for somebody else who has it in a page writes nothing.
      if (!fn || fn.perPerson && fn.store && fn.owner !== owner || going.has(name) || !isDue(fn.schedule!, lastPlanned(fn, owner)?.plannedAt, now)) continue;
      going.set(name, inTurn(() => runPlanned(fn, person, readFor(person))).finally(() => going.delete(name)));
    }
  }
  await Promise.all(going.values());
}

const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

/** Whether a moment of the schedule came after `last`. "Every 5 minutes" is at five past, ten past and so on. */
export function isDue(schedule: Schedule, last: Date | null | undefined, now: Date) {
  if (!last) return true;
  if ("every" in schedule) {
    const every = Number(schedule.every.slice(0, -1)) * units[schedule.every.at(-1)!]!;
    return Math.floor(now.getTime() / every) > Math.floor(last.getTime() / every);
  }
  // As people there see the clock, such as "2026-12-30 09:00". These sort by time.
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: schedule.timeZone, dateStyle: "short", timeStyle: "short" });
  const [here, before] = [clock.format(now), clock.format(last)];
  for (let ago = 0; ago < 8; ago++) {
    const day = new Date(Date.parse(here.slice(0, 10)) - ago * 24 * units.h!);
    const moment = `${day.toISOString().slice(0, 10)} ${schedule.at}`;
    if (moment <= here && (schedule.days?.includes(day.getUTCDay()) ?? true)) return before < moment;
  }
  return false;
}
