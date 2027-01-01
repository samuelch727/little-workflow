import { AsyncLocalStorage } from "node:async_hooks";
import { mock } from "node:test";
import { startAgentServer } from "@little-stack/harness/server";
import type { Place } from "../lib/assistant.ts";
import { call, site } from "./app.ts";

/** What the tests share: the app's pages as a browser runs them, and the assistant on this computer with the stand-in model. */

const { agentFolder, localAssistant } = await import("../agents/assistant/local.ts");
const { signAppToken } = await import("../lib/app-token.ts");
const { Assistant, whoseChat } = await import("../lib/assistant.ts");
const { answersHere } = await import("../lib/assistants.ts");
const { entriesOf } = await import("../lib/entries.ts");
const { watchApp } = await import("../lib/built-apps/watch.ts");
const { noteTaught } = await import("../lib/local-memory.ts");
const { assistantFolder, pageAnswer, saveTriggerAnswer } = await import("../lib/local.ts");
const { own } = await import("../lib/places.ts");
const { standInModel } = await import("../world/stand-in.ts");

/** Starts it the way `dev.ts` does, and gives back what stops it. It has `helpers` when a test is about those. */
export async function startLocalAssistant(model = standInModel(), { helpers = false } = {}) {
  const server = await startAgentServer({
    agentDir: agentFolder, agentName: "assistant", dataDir: assistantFolder, port: 0, token: "a token for tests only", log: () => {},
    loadHarness: async () => await localAssistant({
      dataDir: assistantFolder, model, answers: answersHere, onTaught: noteTaught, watchApp, askPage: pageAnswer, onAnswer: saveTriggerAnswer,
      ...helpers && { helpers: person => ({ url: `${site}/api/agent`, token: signAppToken(person), here: true }) },
    }) as never,
  });
  Object.assign(process.env, { LOCAL_AGENT_URL: server.url, LOCAL_AGENT_TOKEN: "a token for tests only" });
  return () => server.close();
}

// Each browser is signed in as one person. What the page's own code asks this app goes to the route.
export const signedIn = new AsyncLocalStorage<string>();
const network = globalThis.fetch;
mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input, site);
  if (url.origin !== site) return network(input, init);
  init.signal?.throwIfAborted();
  const sent = init.body instanceof Blob ? { file: init.body, headers: { "content-type": new Headers(init.headers).get("content-type")! } } : { body: init.body ? JSON.parse(String(init.body)) : undefined, headers: Object.fromEntries(new Headers(init.headers)) };
  const left = new Promise<never>((_, stop) => init.signal?.addEventListener("abort", () => stop(init.signal!.reason), { once: true }));
  return Promise.race([call(init.method ?? "GET", url.pathname + url.search, { cookie: signedIn.getStore(), ...sent, signal: init.signal }), left]);
});
Object.assign(globalThis, { document: { visibilityState: "visible" } });

/** Opens the app in a browser of its own. */
export async function open(cookie: string, place: Place = { kind: "local", url: `${site}/api/agent`, feedback: false }, eyes?: ConstructorParameters<typeof Assistant>[2]) {
  const mine = await (await call("GET", "/api/chats", { cookie })).json();
  const assistant = new Assistant(place, mine, eyes);
  const as = <T>(run: () => T) => signedIn.run(cookie, run);
  const chat = (id: string) => assistant.read().opened[id]!;
  const page = {
    assistant, as,
    get state() { return assistant.read(); },
    /** The conversation that opens with an assistant. */
    main: (who = own) => assistant.read().open[who]!.chat,
    /** Shows a conversation, and gives back what is on the screen, without what the model thought. */
    show: (id: string) => as(async () => { await assistant.open(id); assistant.look(id); return page.screen(id); }),
    screen: (id: string) => page.drawn(id).filter(({ kind }) => kind !== "thought"),
    drawn: (id: string) => entriesOf(chat(id).chat.messages, { chat: id, away: chat(id).away, news: assistant.read().news[whoseChat(id)], asked: question => { const open = assistant.read().questions[question]; return open?.asks ?? open !== undefined; }, working: assistant.read().working.includes(id), held: assistant.read().held[id] }),
    say: (id: string, text: string) => as(async () => {
      await assistant.open(id);
      assistant.look(id);
      await chat(id).chat.sendMessage({ text });
      return page.screen(id);
    }),
    refresh: () => as(() => assistant.refresh()),
  };
  await page.refresh();
  return page;
}

export const words = (screen: ReturnType<typeof entriesOf>) => screen.map(entry => "text" in entry ? entry.text : entry.kind);

export async function until<T>(look: () => T | undefined | false | Promise<T | undefined | false>) {
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    const found = await look();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Waited 10 seconds for ${look}`);
}
