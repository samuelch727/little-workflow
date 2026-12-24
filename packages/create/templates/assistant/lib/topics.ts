import type { ChatSummary } from "@little-stack/littledb/agents/client";
import { dayWords, inSentence } from "./dates.ts";

/** Where a new topic starts. It is saved with its first message. */
export const newTopic = (say?: string) => `/t/topic-${crypto.randomUUID()}${say ? `?${new URLSearchParams({ say })}` : ""}`;

/** The main conversation with a message started. The person finishes and sends it. */
export const askInMain = (say: string) => `/?${new URLSearchParams({ say })}`;

/** A topic is called by its first message, and an earlier main conversation by the day it began. */
export const chatTitle = ({ id, title, createdAt }: ChatSummary) => id.startsWith("main") ? `Conversation from ${inSentence(dayWords(createdAt))}` : title;
