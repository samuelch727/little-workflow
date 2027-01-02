import { useEffect, useState } from "react";
import type { Page } from "./pages";
import { appPath } from "./places";
import { send, useWork } from "./send";

// What a page can do on this device: be an app of its own, and notify the person.

/** An iPad says that it is a Mac, but no Mac has a touch screen. */
export const isApple = () => /iPhone|iPad/u.test(navigator.userAgent) || /Macintosh/u.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
/** Whether the page was opened from a Home Screen or as an app. */
export const isInstalled = () => window.matchMedia("(display-mode: standalone)").matches;

/** Chrome, Edge and Android offer to install a page with this event, and wait for the person to press something. */
type Offer = Event & { prompt: () => Promise<{ outcome: "accepted" | "dismissed" }> };
let offer: Offer | undefined;
const heard = new Set<() => void>();
function hear(next?: Offer) {
  offer = next;
  for (const tell of heard) tell();
}
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", event => { event.preventDefault(); hear(event as Offer); });
  window.addEventListener("appinstalled", () => hear());
}

/** How to install the page that is open. `button` has something to press, and the others are words for the person. */
export type Way = "installed" | "button" | "share" | "dock" | "menu";

/** Undefined until the browser knows. */
export function useInstall() {
  const [way, setWay] = useState<Way>();
  useEffect(() => {
    const look = () => setWay(isInstalled() ? "installed" : offer ? "button" : isApple() ? "share"
      // These browsers say nothing when the page is an app here already.
      : "onbeforeinstallprompt" in window ? undefined : /^((?!chrome|android|firefox).)*safari/iu.test(navigator.userAgent) ? "dock" : "menu");
    look();
    heard.add(look);
    return () => { heard.delete(look); };
  }, []);
  return { way, install: async () => { if ((await offer?.prompt())?.outcome === "accepted") hear(); } };
}

/** The worker of one page. It shows the notifications, and says so when the app can't be reached. */
export async function startWorker(page: string) {
  const registration = await navigator.serviceWorker.register("/page-worker.js", { scope: appPath(page), updateViaCache: "none" });
  const starts = registration.installing ?? registration.waiting;
  if (!registration.active && starts) await new Promise<void>(resolve => starts.addEventListener("statechange", () => { if (starts.state === "activated") resolve(); }));
  return registration;
}

/** `install`: an iPad and an iPhone notify only from the Home Screen. `address`: a browser does this only for https. `none`: it can't at all. */
export type Hears = "on" | "off" | "blocked" | "install" | "address" | "none";

async function subscriptionOf(page: string) {
  const found = await navigator.serviceWorker.getRegistration(appPath(page));
  return found && new URL(found.scope).pathname === appPath(page) ? await found.pushManager.getSubscription() : null;
}

/** Whether whoever is signed in allowed these, or one of them. What somebody else allowed in this browser ends here. */
async function claim(subscriptions: PushSubscription[]) {
  const { on } = await send<{ on: string[] }>("PATCH", "/api/devices", { endpoints: subscriptions.map(({ endpoint }) => endpoint) });
  await Promise.all(subscriptions.filter(({ endpoint }) => !on.includes(endpoint)).map(each => each.unsubscribe()));
  return on.length > 0;
}

/** For whatever a signed-in person opens. */
export function useArrival() {
  useEffect(() => void (async () => {
    // The pages only read the session. This one call from the browser renews it, so a person who comes back often stays signed in.
    await fetch("/api/auth/get-session");
    const workers = await navigator.serviceWorker?.getRegistrations() ?? [];
    const allowed = (await Promise.all(workers.map(({ pushManager }) => pushManager?.getSubscription()))).filter(each => each != null);
    if (allowed.length) await claim(allowed);
  })().catch(() => {}), []);
}

async function hears(page: string): Promise<Hears> {
  if (!window.isSecureContext) return "address";
  if (!("PushManager" in window && "Notification" in window && "serviceWorker" in navigator)) return isApple() && !isInstalled() ? "install" : "none";
  if (Notification.permission === "denied") return "blocked";
  const subscription = Notification.permission === "granted" && await subscriptionOf(page);
  return subscription && await claim([subscription]) ? "on" : "off";
}

/** Whether this device hears from a page, and a way to change it. Each device has its own switch. */
export function useNotices({ id }: Pick<Page, "id">) {
  const [now, setNow] = useState<Hears>();
  const { busy, error, run } = useWork();
  useEffect(() => {
    let here = true;
    void hears(id).catch((): Hears => "off").then(now => { if (here) setNow(now); });
    return () => { here = false; };
  }, [id]);
  const change = (on: boolean) => run(async () => {
    if (!on) {
      const subscription = await subscriptionOf(id);
      if (subscription) {
        await send("DELETE", "/api/devices", { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
      return setNow("off");
    }
    // First of all, because a browser asks the person only right after they pressed something.
    const allowed = await Notification.requestPermission();
    if (allowed !== "granted") return setNow(allowed === "denied" ? "blocked" : "off");
    const [{ pushManager }, { key }] = await Promise.all([startWorker(id), send<{ key: string }>("GET", "/api/devices")]);
    // One from before can be for a key that the app no longer has.
    await (await pushManager.getSubscription())?.unsubscribe();
    const subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .catch(() => { throw new Error("The notification service of this browser did not answer. Try again."); });
    await send("POST", "/api/devices", { page: id, ...subscription.toJSON() });
    setNow("on");
  });
  return { now, busy, error, change };
}
