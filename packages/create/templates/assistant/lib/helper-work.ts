import { setTimeout as pause } from "node:timers/promises";
import { uiDataRoute, UIDataError, type PageStore, type UIPages } from "@little-ui/ai-sdk";
import { addInterfaces, withInterfaces } from "@little-ui/ai-sdk/client";
import { isToolUIPart, type UIMessage } from "ai";
import { functionDraft } from "../agents/assistant/functions.ts";
import { read } from "../agents/assistant/helpers.ts";
import { inputDraft } from "../agents/assistant/inputs.ts";
import { catalog, pageActions } from "../agents/assistant/interfaces.ts";
import { describeInput } from "./arrivals.ts";
import { Calls } from "./calls.ts";
import { listInputs, makeInput } from "./data-inputs.ts";
import { writeDocument } from "./document-drafts.ts";
import { askDatabase, describeDatabases } from "./databases.ts";
import { answered, documentCalls } from "./document-tools.ts";
import { changeDocument, listDocuments, readDocument, reading } from "./documents.ts";
import { readFunction, writeFunction } from "./functions.ts";
import { parse } from "./guard.ts";
import { agentIn } from "./littledb.ts";
import { checkedDocument } from "./office/checks.ts";
import { findPage, pages } from "./pages.ts";
import { activePerson, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { acts, answers, readFor } from "./sources.ts";

// A helper makes and changes pages and documents while the person goes on talking, or has closed the page. So the app does
// what it calls for, and not the page, as it would for the assistant itself. Everything happens as the person it works for,
// and as they are at that moment: somebody can be blocked, or go to another team, while a helper works for them.

/** In milliseconds. LittleDB waits 120 seconds for an answer, and a helper waits less than that for another one. */
const longest = 100_000;
/** A page that is open says within this time that it makes a picture. */
const forPictures = 8_000;

type Run = Parameters<Calls["once"]>[0];
type Work = { over: Promise<boolean>; more: boolean };
type Kept = { helpersAtWork?: Map<string, Work>; pagesInHand?: Map<string, { helper: string; free: Promise<void> }>; callsOnPage?: Set<string> };
/** Next.js loads this file more than once, so they are kept outside it. */
const kept = globalThis as Kept, atWork = kept.helpersAtWork ??= new Map(), inHand = kept.pagesInHand ??= new Map(), onPage = kept.callsOnPage ??= new Set();

/** The person's page says that it does this call now. Pictures and tries can take it a while. */
export function pageDoes(person: Person, call: string) {
  const key = `${person.id} ${call}`;
  onPage.add(key);
  setTimeout(() => onPage.delete(key), longest).unref();
}

/** The answer to a call that only an open page can do, once it's clear that there is none. */
export async function withoutPage(person: Person, call: string, within = forPictures) {
  await pause(within, undefined, { ref: false });
  if (onPage.delete(`${person.id} ${call}`)) await pause(longest, undefined, { ref: false });
  return { error: "The person has closed the app, and only their page can do this. Go on without it." };
}

function asNow({ id }: Person) {
  const person = activePerson(id);
  if (!person) throw new Refused(403, "This person can't use the app any more.");
  return person;
}

/** Does what a helper calls for, until its answer is over. True when the answer came to its end. */
export function workFor(who: Person, helper: string, timeZone?: string): Promise<boolean> {
  const key = `${who.id} ${helper}`, now = atWork.get(key);
  if (now) {
    now.more = true;
    return now.over;
  }
  const work: Work = { over: Promise.resolve(false), more: false };
  work.over = (async () => {
    for (let finished = false, failed = 0; ; await pause(500)) {
      const person = activePerson(who.id);
      if (!person) return false;
      const agent = agentIn(person, helper, timeZone);
      work.more = false;
      const messages = addInterfaces(await agent.history(helper).catch((): UIMessage[] => []), { catalog, pageActions });
      const hand = handOf(person, helper, versionsIn(messages), timeZone);
      try {
        const answer = await withInterfaces(interfaces => agent.transport({ tools: hand.tools(interfaces), runToolsOnReconnect: true }), { catalog, pageActions, messages, pages: hand.pages })
          .reconnectToStream({ chatId: helper });
        // The person can have told it something else, and then it goes on with that.
        if (answer) finished = await read(hand.calls.watch(answer));
        else if (!work.more) return finished;
      } catch (error) {
        if (++failed > 5) throw error;
      } finally {
        hand.letGo();
      }
    }
  })().finally(() => atWork.delete(key));
  atWork.set(key, work);
  return work.over;
}

/** The version of each page that the helper knows from its answers before. */
function versionsIn(messages: UIMessage[]) {
  const outputs = messages.flatMap(({ parts }) => parts.filter(isToolUIPart)).map(({ output }) => (output ?? {}) as { pageId?: string; version?: number });
  return new Map(outputs.flatMap(({ pageId, version }) => pageId && version ? [[pageId, version] as const] : []));
}

/** What the app does for a helper during one answer. `seen` has the version of each page that it knows. */
function handOf(person: Person, helper: string, seen: Map<string, number>, timeZone?: string) {
  const calls = new Calls(), { promise: free, resolve } = Promise.withResolvers<void>();
  const sees = <Seen extends { id: string; version: number } | null | undefined>(page: Seen) => {
    if (page) seen.set(page.id, page.version);
    return page;
  };
  /** Two helpers that change the same page take turns. So the second one begins with what the first one made of it. */
  async function take(page: string) {
    for (const until = Date.now() + longest; ;) {
      const before = inHand.get(page), left = until - Date.now();
      if (!before || before.helper === helper) return void inHand.set(page, { helper, free });
      // It goes on then. Whoever saves second has to open the page again.
      if (left <= 0) return;
      await Promise.race([before.free, pause(left, undefined, { ref: false })]);
    }
  }
  const store: PageStore<Person> = {
    list: pages.list,
    async get(id, viewer) {
      if (findPage(viewer, id)?.owner.me) await take(id);
      return sees(findPage(asNow(viewer), id));
    },
    async save(draft, viewer) {
      const now = draft.id === undefined ? undefined : findPage(viewer, draft.id);
      if (now && now.version !== seen.get(now.id)) throw new UIDataError(`This page is at version ${now.version}, and you have not seen that one. Open it again with open_page, make your change there, and save that.`, 409);
      return sees(await pages.save(draft, viewer));
    },
  };
  const own = {
    write_function: (draft: object) => { const writer = asNow(person); return writeFunction(writer, { ...parse(functionDraft, draft), timeZone }, readFor(writer)); },
    read_function: ({ function: id, input }: { function: string; input?: object }) => { const reader = asNow(person); return readFunction(reader, id, readFor(reader), input); },
    make_input: (draft: object) => makeInput(asNow(person), parse(inputDraft, draft)),
    read_input: ({ input }: { input?: string }) => input ? describeInput(asNow(person), input) : { inputs: listInputs(asNow(person)) },
    find_databases: ({ database }: { database?: string }) => describeDatabases(asNow(person), database),
    ask_database: async ({ database, ...question }: { database: string; sql: string; excel?: string }) => answered(await askDatabase(asNow(person), database, { ...question, timeZone })),
    ...documentCalls({
      find: async words => listDocuments(asNow(person), words),
      read: async (id, part) => readDocument(asNow(person), id, part),
      make: async (draft, call) => writeDocument(asNow(person), call, await reading(() => checkedDocument(draft))),
      change: async (id, changes) => changeDocument(asNow(person), id, changes),
    }),
    ...Object.fromEntries(["look", "try_page"].map(name => [name, (_input: unknown, { toolCallId }: { toolCallId: string }) => withoutPage(person, toolCallId)])),
  };
  return {
    calls, pages: pagesIn(store, person),
    tools: (interfaces: object) => Object.fromEntries(Object.entries({ ...interfaces, ...own }).map(([name, run]) => [name, calls.once(run as Run)])),
    letGo() {
      for (const [page, each] of inHand) if (each.free === free) inHand.delete(page);
      resolve();
    },
  };
}

/** The app's pages as one person uses them. little-ui checks what is saved, as it does for a browser. */
function pagesIn(store: PageStore<Person>, person: Person): UIPages {
  const route = uiDataRoute<Person>({ viewer: () => asNow(person), sources: answers, actions: acts, pages: store, pageActions, catalog });
  const ask = async (asked: object) => {
    const response = await route(new Request("http://localhost/api/ui", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(asked) }));
    const answer = await response.json() as { ok: boolean; value?: unknown; error?: string };
    if (!answer.ok) throw new Error(answer.error);
    return answer.value as never;
  };
  return { save: page => ask({ type: "save-page", page }), get: id => ask({ type: "get-page", id }), list: () => ask({ type: "list-pages" }) };
}
