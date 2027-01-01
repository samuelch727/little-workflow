// The browser keeps this for each page that somebody installed or hears from. It shows the page's notifications, and says
// so when the app can't be reached. `lib/device.ts` starts it.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

// `lib/push.ts` writes it.
self.addEventListener("push", event => {
  const { title, navigate, ...rest } = event.data.json().notification;
  event.waitUntil(self.registration.showNotification(title, { ...rest, data: navigate }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window" });
    if (!open) return self.clients.openWindow(event.notification.data);
    // Loaded anew, so it shows what the notification is about.
    await open.navigate(event.notification.data);
    return open.focus();
  })());
});

const away = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not connected</title>
<style>:root { color-scheme: light dark } body { display: grid; min-height: 100dvh; place-content: center; justify-items: center; gap: .5rem; margin: 0; padding: 1.5rem; box-sizing: border-box; font: 1rem/1.5 system-ui, sans-serif; text-align: center }
h1 { margin: 0; font-size: 1.125rem; font-weight: 500 } p { margin: 0; opacity: .65 } button { margin-top: 1rem; padding: .625rem 1rem; border: 0; border-radius: .625rem; background: CanvasText; color: Canvas; font: inherit; font-weight: 500 }</style>
<h1>Can't connect</h1><p>Check your network, then try again.</p><button onclick="location.reload()">Try again</button>`;

self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => new Response(away, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } })));
});
