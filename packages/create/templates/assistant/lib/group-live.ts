import type { GroupMessage } from "./group-messages.ts";
import type { Group } from "./groups.ts";
import type { DocumentEvent } from "./rooms.ts";

// What happens in group chats and in open documents reaches the open pages at once: each has one request open, and the app writes into it.
// Nothing asks again and again. The pages have to be on the same server, as its database is.

export type LiveEvent = { kind: "groups"; groups: Group[] } | { kind: "message"; group: string; message: GroupMessage } | DocumentEvent;

type Page = { person: string; id?: string; send: (event: LiveEvent) => void };
/** Next.js loads this file more than once, so the open pages are kept outside it. */
const pages = (globalThis as { groupPages?: Set<Page> }).groupPages ??= new Set();

/** Tells every open page of these people. The event is made only when there is one. */
export function tell(people: string[], event: () => LiveEvent) {
  const open = [...pages].filter(({ person }) => people.includes(person));
  if (!open.length) return;
  const what = event();
  for (const { send } of open) send(what);
}

/** Tells one open page of this person, by the id that it gave itself. Others can see that id, so it says nothing about who it is. */
export function tellPage(person: string, id: string, event: LiveEvent) { for (const page of pages) if (page.id === id && page.person === person) page.send(event); }
/** Whether this person has a page with that id open. */
export const hasPage = (person: string, id: string) => [...pages].some(page => page.id === id && page.person === person);

const secondsBetweenChecks = 25;

type Listening = { person: string; page?: string; first: () => LiveEvent; mayStay: () => Promise<boolean>; left?: () => void; closed: AbortSignal };
/** Keeps a page up to date, until it closes or `mayStay` says no. `first` is what it hears at once. */
export function listen({ person, page: id, first, mayStay, left, closed }: Listening) {
  const text = new TextEncoder();
  let end = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // The page may have left while the app looked who it is. Nothing would tell that again.
      if (closed.aborted) return controller.close();
      const page: Page = { person, id, send: event => controller.enqueue(text.encode(`data: ${JSON.stringify(event)}\n\n`)) };
      // Something has to come now and then, or what stands between the page and the app closes the request.
      const timer = setInterval(async () => {
        const stays = await mayStay().catch(() => false);
        if (!pages.has(page)) return;
        if (stays) return controller.enqueue(text.encode(":\n\n"));
        end();
        controller.close();
      }, secondsBetweenChecks * 1000);
      end = () => {
        clearInterval(timer);
        if (pages.delete(page)) left?.();
      };
      closed.addEventListener("abort", end, { once: true });
      // In this order, so nothing falls in between.
      pages.add(page);
      page.send(first());
    },
    cancel: () => end(),
  });
}
