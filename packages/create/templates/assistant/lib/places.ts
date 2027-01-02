import { startOf } from "../agents/assistant/shared.ts";

// Where the pages of an assistant and its conversations are.

/** The person's own assistant. Nobody shares it, so it has no id. */
export const own = "own";

/** The name of a conversation that takes the place of another. LittleDB has it from its first message on. */
export const newChat = (assistant: string) => `${startOf(assistant === own ? undefined : assistant)}chat-${crypto.randomUUID()}`;

/** The conversation with an assistant. `say` starts a message there, and the person finishes and sends it. */
export const assistantPage = (assistant = own, say?: string) => `${assistant === own ? "/" : `/a/${assistant}`}${saying(say)}`;

/** A message to the person's own assistant, from another page. */
export const askOwn = (say: string) => assistantPage(own, say);

/** One conversation by its name, also an earlier one that can only be read. */
export const chatPage = (chat: string, say?: string) => `/c/${chat}${saying(say)}`;

const saying = (say?: string) => say ? `?${new URLSearchParams({ say })}` : "";

export const groupPage = (group: string) => `/g/${group}`;

/** A page by itself, without the rest of the app. This is what people put on a Home Screen. */
export const appPath = (page: string) => `/pages/${page}/app`;

/** A document by itself, for an app outside the browser. */
export const documentAppPath = (document: string) => `/documents/${document}/app`;

/** One live view of a conversation by itself, for the same app. */
export const viewAppPath = "/view/app";

/** An app outside the browser adds this to the name of its web view. What the app has itself is then left out of a page. */
export const nativeApp = "PebbleApp";
