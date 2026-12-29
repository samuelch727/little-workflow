import type { GroupMessage } from "./group-messages.ts";
import type { Group } from "./groups.ts";

// What happens in group chats reaches the open pages at once: each has one request open, and the app writes into it.
// Nothing asks again and again. The pages have to be on the same server, as its database is.

export type LiveEvent = { kind: "groups"; groups: Group[] } | { kind: "message"; group: string; message: GroupMessage };

type Page = { person: string; send: (event: LiveEvent) => void };
/** Next.js loads this file more than once, so the open pages are kept outside it. */
const pages = (globalThis as { groupPages?: Set<Page> }).groupPages ??= new Set();

/** Tells every open page of these people. The event is made only when there is one. */
export function tell(people: string[], event: () => LiveEvent) {
  const open = [...pages].filter(({ person }) => people.includes(person));
  if (!open.length) return;
  const what = event();
  for (const { send } of open) send(what);
}

const secondsBetweenChecks = 25;

/** Keeps a page up to date, until it closes or `mayStay` says no. `first` is what it hears at once. */
export function listen(person: string, first: () => LiveEvent, mayStay: () => Promise<boolean>, closed: AbortSignal) {
  const text = new TextEncoder();
  let end = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const page: Page = { person, send: event => controller.enqueue(text.encode(`data: ${JSON.stringify(event)}\n\n`)) };
      // Something has to come now and then, or what stands between the page and the app closes the request.
      const timer = setInterval(async () => {
        const stays = await mayStay().catch(() => false);
        if (!pages.has(page)) return;
        if (stays) return controller.enqueue(text.encode(":\n\n"));
        end();
        controller.close();
      }, secondsBetweenChecks * 1000);
      end = () => {
        pages.delete(page);
        clearInterval(timer);
      };
      closed.addEventListener("abort", end, { once: true });
      // In this order, so nothing falls in between.
      pages.add(page);
      page.send(first());
    },
    cancel: () => end(),
  });
}
