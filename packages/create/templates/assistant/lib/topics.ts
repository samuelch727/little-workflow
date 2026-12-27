import type { State } from "./assistant.ts";
import { dayWords, inSentence } from "./dates.ts";

/** Where a new topic starts. It is saved with its first message. */
export const newTopic = (say?: string) => `/t/topic-${crypto.randomUUID()}${say ? `?${new URLSearchParams({ say })}` : ""}`;

/** The main conversation with a message started. The person finishes and sends it. */
export const askInMain = (say: string) => `/?${new URLSearchParams({ say })}`;

/** A topic is called what the person called it, or by its first message. An earlier main conversation is called by the day it began. */
export function chatTitle({ chats, names }: Pick<State, "chats" | "names">, id: string) {
  const chat = chats.find(chat => chat.id === id);
  if (id.startsWith("main") && chat) return `Conversation from ${inSentence(dayWords(chat.createdAt))}`;
  return names[id] || chat?.title;
}
