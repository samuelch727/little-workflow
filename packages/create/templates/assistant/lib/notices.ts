import { and, asc, eq } from "drizzle-orm";
import { db } from "./db.ts";
import { foundIn } from "./found.ts";
import { iconPath } from "./page-icons.ts";
import { findPage, type Page } from "./pages.ts";
import { activePerson, type Person } from "./people.ts";
import { appPath } from "./places.ts";
import { push, pushServices, type Subscription } from "./push.ts";
import { Refused } from "./refused.ts";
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
  shared.telling ??= setInterval(() => void tellOnce(), pace);
}

/** Looks at every page that somebody wants to hear from. */
export async function tellOnce() {
  const all = db().select({ person: pageDevice.person, page: pageDevice.page }).from(pageDevice).groupBy(pageDevice.person, pageDevice.page).all();
  await Promise.all(all.map(each => tell(each).catch(error => console.error("A page could not look whether to notify somebody.", error))));
}

async function tell({ person: who, page: id }: Pick<Device, "person" | "page">) {
  const person = activePerson(who);
  const page = person && findPage(person, id);
  const theirs = and(eq(pageDevice.person, who), eq(pageDevice.page, id));
  const [first] = db().select().from(pageDevice).where(theirs).orderBy(asc(pageDevice.saidAt)).limit(1).all();
  const now = page && first && await foundIn(person, page, "notify", first.saidAt);
  if (!now) return;
  const lasts = now.filter(({ at }) => !at).map(({ found }) => found).join("\n");
  // Read only now, and written before anything else happens. So two of these at a time never tell the same.
  const devices = db().select().from(pageDevice).where(theirs).all();
  await Promise.all(devices.map(async device => {
    const here = eq(pageDevice.endpoint, device.endpoint);
    const again = lasts && (lasts !== device.said || device.over && Date.now() - device.saidAt.getTime() > rest);
    const words = [...again ? [lasts] : [], ...now.filter(({ at }) => at && at > device.saidAt).map(({ found }) => found)];
    if (!words.length) return void (device.over !== !lasts && db().update(pageDevice).set({ over: !lasts }).where(here).run());
    db().update(pageDevice).set({ said: lasts || device.said, saidAt: new Date(), over: !lasts }).where(here).run();
    try {
      await send(device, page, words.join("\n"));
    } catch (error) {
      const { said, saidAt, over } = device;
      db().update(pageDevice).set({ said, saidAt, over }).where(here).run();
      throw error;
    }
  }));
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
  if (!pushServices.some(service => service.test(subscription.endpoint))) throw new Refused(400, "This app can't send notifications to this browser.");
  const sent = await send({ ...subscription, site }, page, `You hear from it when ${notices.map(({ when }) => when).join(", or ")}.`).catch((error: Error) => {
    console.error("A first notification could not be sent.", error);
    throw new Refused(502, "The notification service of this browser didn't take it. The app needs a way out to the internet for this.");
  });
  if (!sent) throw new Refused(409, "This browser has given up its notifications. Try again.");
  const set = { person: person.id, page: id, session, site, p256dh: subscription.p256dh, auth: subscription.auth, said: null, saidAt: new Date(), over: false };
  db().insert(pageDevice).values({ endpoint: subscription.endpoint, ...set }).onConflictDoUpdate({ target: pageDevice.endpoint, set }).run();
}

/** Whether this device hears from its page. It stays with the person who allowed it: for somebody else who signs in there, it is off. */
export function deviceIsOn(person: Person, session: string, endpoint: string) {
  const mine = eq(pageDevice.endpoint, endpoint);
  // A sign-in that ran out left it on. It goes on with the new one.
  if (db().update(pageDevice).set({ session }).where(and(mine, eq(pageDevice.person, person.id))).run().changes) return true;
  db().delete(pageDevice).where(mine).run();
  return false;
}

export function forgetDevice(person: Person, endpoint: string) {
  db().delete(pageDevice).where(and(eq(pageDevice.endpoint, endpoint), eq(pageDevice.person, person.id))).run();
}
