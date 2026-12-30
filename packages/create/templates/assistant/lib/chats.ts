import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { assistantsOf, notesOfAssistant, type SharedAssistant } from "./assistants.ts";
import { db } from "./db.ts";
import type { Notice } from "./littledb.ts";
import { notesOf, type Person } from "./people.ts";
import { plannedPages, type Planned } from "./pages.ts";
import { newChat, own } from "./places.ts";
import { seenChat, talk } from "./schema.ts";
import { wakesOf, type Wake } from "./wakes.ts";

/** The name of a conversation. `places.ts` makes them, and `helper-chat.ts` those with a helper. */
export const chatId = z.string().regex(/^[\w-]{1,100}$/u, "There is no such conversation.");

/** What this app keeps about a person's assistants and conversations. The conversations are in LittleDB. */
export type Mine = {
  /** The assistants they share with others. */
  assistants: SharedAssistant[];
  /** The one conversation with each assistant. It took the place of an earlier one at `since`. `own` is the person's own assistant. */
  open: Record<string, { chat: string; since: number }>;
  /** How many turns of each conversation the person has read. More turns than that means something new. */
  seen: Record<string, number>;
  /** The pages that may wake the person's own assistant. */
  wakes: Wake[];
  /** Their own pages that do something by themselves. */
  planned: Planned[];
  /** From whoever runs this app for them. The page asks for it with the rest of the news. */
  notice?: Notice | null;
};

export function mine(person: Person, learned?: Map<string, number>): Mine {
  const assistants = assistantsOf(person, learned);
  const rows = db().select().from(seenChat).where(eq(seenChat.person, person.id)).all();
  const open = [undefined, ...assistants].map(assistant => {
    const { chat, since } = talkWith(person, assistant);
    return [assistant?.id ?? own, { chat, since: since.getTime() }] as const;
  });
  return { assistants, open: Object.fromEntries(open), seen: Object.fromEntries(rows.map(({ chat, turns }) => [chat, turns])), wakes: wakesOf(person), planned: plannedPages(person) };
}

/**
 * What a person has with one assistant, or with their own: one conversation that goes on for good, as with a colleague.
 * LittleDB keeps a conversation on the shared notes it started with, and refuses the next message when the person would
 * read others now. Only then another one takes its place, and the one before can still be read.
 */
export function talkWith(person: Pick<Person, "id" | "team">, assistant?: Pick<SharedAssistant, "id" | "team">) {
  const id = assistant?.id ?? own;
  const notes = assistant ? notesOfAssistant(assistant) : notesOf(person.team);
  db().insert(talk).values({ person: person.id, assistant: id, chat: assistant ? newChat(id) : "main", notes, since: new Date(0) }).onConflictDoUpdate({
    target: [talk.person, talk.assistant],
    set: { chat: newChat(id), notes, since: new Date() },
    setWhere: ne(talk.notes, notes),
  }).run();
  return db().select().from(talk).where(and(eq(talk.person, person.id), eq(talk.assistant, id))).get()!;
}

export function markSeen(person: Person, chat: string, turns: number) {
  db().insert(seenChat).values({ person: person.id, chat, turns }).onConflictDoUpdate({
    target: [seenChat.person, seenChat.chat], set: { turns: sql`max(${seenChat.turns}, excluded.turns)` },
  }).run();
}
