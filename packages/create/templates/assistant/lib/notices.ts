import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "./db.ts";
import { foundIn } from "./found.ts";
import { iconPath } from "./page-icons.ts";
import { findPage, type Page } from "./pages.ts";
import type { Person } from "./people.ts";
import { appPath } from "./places.ts";
import { push, pushServices, type Subscription } from "./push.ts";
import { Refused } from "./refused.ts";
import { keepDoing, lookAtEach, pageFor } from "./rounds.ts";
import { pageDevice } from "./schema.ts";

// A page can tell people something on their devices, when one of its functions has a `notify`. Each person allows that for
// themselves, on each device. It costs no turn of the model. Every time the page is opened as this person again, so
// somebody whom it isn't shared with any more hears nothing.

type Device = typeof pageDevice.$inferSelect;

/** In milliseconds. How often it looks. */
const pace = 60_000;
/** What was over and is so again is told again after this. */
const rest = 3_600_000;

const shared = globalThis as { telling?: ReturnType<typeof setInterval> };

/** `instrumentation.ts` calls this once, when the app starts. */
export function keepTelling() {
  shared.telling ??= keepDoing(tellOnce, pace);
}

/** Looks at every page that somebody wants to hear from. */
export async function tellOnce() {
  const all = db().select({ person: pageDevice.person, page: pageDevice.page }).from(pageDevice).groupBy(pageDevice.person, pageDevice.page).all();
  await lookAtEach(all, tell);
}

async function tell({ person: who, page: id }: Pick<Device, "person" | "page">) {
  const its = pageFor(who, id);
  const theirs = and(eq(pageDevice.person, who), eq(pageDevice.page, id));
  const [first] = db().select().from(pageDevice).where(theirs).orderBy(asc(pageDevice.saidAt)).limit(1).all();
  if (!its || !first) return;
  const now = await foundIn(its.person, its.page, "notify", first.saidAt);
  // The functions can take a minute, and somebody can lose the page or sign out in the meantime.
  if (!pageFor(who, id)) return;
  await Promise.all(db().select().from(pageDevice).where(theirs).all().map(async device => {
    const here = eq(pageDevice.endpoint, device.endpoint);
    const { words, told } = newsFor(device, now);
    // Written before it is sent, so it never goes out twice.
    if (told) db().update(pageDevice).set({ told, ...words.length && { saidAt: new Date() } }).where(here).run();
    if (!words.length) return;
    try {
      await send(device, its.page, words.join("\n"));
    } catch (error) {
      db().update(pageDevice).set({ told: device.told, saidAt: device.saidAt }).where(here).run();
      throw error;
    }
  }));
}

/** What a device hasn't heard yet. Each function is apart, so what one still says is no news when another one changes or fails. */
function newsFor({ saidAt, told: before }: Device, now: Awaited<ReturnType<typeof foundIn<"notify">>>) {
  const words: string[] = [], changed: Device["told"] = {};
  for (const { id, found, at } of now) {
    const last = before[id];
    const again = last && last.over && Date.now() - last.at > rest;
    if (found && (at ? at.getTime() > (last?.at ?? saidAt.getTime()) : found !== last?.said || again)) {
      words.push(found);
      changed[id] = { said: found, at: Date.now(), over: false };
    } else if (last && found !== undefined && last.over !== !found) changed[id] = { ...last, over: !found };
  }
  return { words, told: Object.keys(changed).length ? { ...before, ...changed } : undefined };
}

/** False when the device is gone. Then it is forgotten here too. */
async function send(device: Pick<Device, "endpoint" | "p256dh" | "auth" | "site">, { id, title, icon }: Page, body: string) {
  const sent = await push(device, { title, body, navigate: device.site + appPath(id), icon: device.site + iconPath(icon) });
  if (!sent) db().delete(pageDevice).where(eq(pageDevice.endpoint, device.endpoint)).run();
  return sent;
}

/** When a page notifies people, in words. */
export const noticesOf = ({ runs }: Pick<Page, "runs">) => runs.flatMap(({ notifies }) => notifies ?? []);

/** From now on this device hears from the page. It gets a first notification at once, so the person sees that it works. */
export async function addDevice(person: Person, session: string, id: string, site: string, subscription: Subscription) {
  const page = findPage(person, id);
  if (!page) throw new Refused(404, "This page is not here any more.");
  const notices = noticesOf(page);
  if (!notices.length) throw new Refused(409, "Nothing on this page notifies anybody.");
  const { endpoint, p256dh, auth } = subscription;
  if (!pushServices.some(service => service.test(endpoint))) throw new Refused(400, "This app can't send notifications to this browser.");
  const set = { person: person.id, page: id, session, site, p256dh, auth, saidAt: new Date(), told: {} };
  // Before anything is sent. So whoever signs out in the meantime takes it along.
  db().insert(pageDevice).values({ endpoint, ...set }).onConflictDoUpdate({ target: pageDevice.endpoint, set }).run();
  const sent = await send({ ...subscription, site }, page, `You hear from it when ${notices.map(({ when }) => when).join(", or ")}.`).catch((error: Error) => {
    console.error("A first notification could not be sent.", error);
    forgetDevice(person, endpoint);
    throw new Refused(502, "The notification service of this browser didn't take it. The app needs a way out to the internet for this.");
  });
  if (!sent) throw new Refused(409, "This browser has given up its notifications. Try again.");
}

/**
 * Somebody has opened the app in a browser that hears from pages. What another person allowed there ends now, and what
 * they allowed themselves goes with this sign-in. So it ends when they sign out, also when it was an earlier sign-in that
 * ran out. Answers with what is theirs.
 */
export function claimDevices(person: Person, session: string, endpoints: string[]) {
  const here = inArray(pageDevice.endpoint, endpoints);
  db().delete(pageDevice).where(and(here, ne(pageDevice.person, person.id))).run();
  return db().update(pageDevice).set({ session }).where(here).returning({ endpoint: pageDevice.endpoint }).all().map(({ endpoint }) => endpoint);
}

export function forgetDevice(person: Person, endpoint: string) {
  db().delete(pageDevice).where(and(eq(pageDevice.endpoint, endpoint), eq(pageDevice.person, person.id))).run();
}
