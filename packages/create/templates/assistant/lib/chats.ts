import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db.ts";
import { chatsOf, type Person } from "./people.ts";
import { seenChat } from "./schema.ts";

/** A main conversation, a topic beside it, or what the assistant and one of its helpers say. */
export const chatId = z.string().regex(/^(?:main(?:-\d+)?|(?:topic|helper)-[\w-]{1,60})$/u, "There is no such conversation.");

/**
 * What this app keeps about a person's conversations. The conversations are in LittleDB.
 * `main` is as in `chatsOf`. A conversation begun before `since` can only be read.
 * `seen` is how many turns of each one the person has read. More turns than that means something new.
 */
export type Mine = { main: string[]; since: number; seen: Record<string, number> };

export function mine(person: Person): Mine {
  const rows = db().select().from(seenChat).where(eq(seenChat.person, person.id)).all();
  return { ...chatsOf(person), seen: Object.fromEntries(rows.map(({ chat, turns }) => [chat, turns])) };
}

export function markSeen(person: Person, chat: string, turns: number) {
  db().insert(seenChat).values({ person: person.id, chat, turns }).onConflictDoUpdate({
    target: [seenChat.person, seenChat.chat], set: { turns: sql`max(${seenChat.turns}, excluded.turns)` },
  }).run();
}
