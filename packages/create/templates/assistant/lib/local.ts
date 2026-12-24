import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { UIMessage } from "ai";
import { asc, eq, sql } from "drizzle-orm";
import { dataFolder, db } from "./db.ts";
import { localAnswer, localMessage } from "./schema.ts";

// What the app keeps itself while the assistant runs on this computer. LittleDB does this for a deployed assistant.
// A conversation is called `<person>.<chat>`, such as `ada.main`.

export const assistantFolder = join(dataFolder, "assistant");

/** A message a trigger caused says which one, so the page can show why it is there. */
export type LocalMessage = UIMessage<{ trigger?: { id: string; label?: string } }>;

export function saveMessage(session: string, message: LocalMessage) {
  db().insert(localMessage).values({ id: message.id, session, message, at: new Date() })
    .onConflictDoUpdate({ target: localMessage.id, set: { message }, setWhere: eq(localMessage.session, session) }).run();
}

/** Saves what the assistant wrote on its own, after a trigger. */
export function saveTriggerAnswer({ session, trigger, label, text }: { session: string; trigger: string; label?: string; text: string }) {
  saveMessage(session, {
    id: randomUUID(), role: "assistant", parts: [{ type: "text", text }],
    metadata: { trigger: { id: trigger, ...label && { label } } },
  });
}

export function loadChat(session: string): LocalMessage[] {
  return db().select().from(localMessage).where(eq(localMessage.session, session)).orderBy(asc(localMessage.at), sql`rowid`).all()
    .map(({ message }) => message as LocalMessage);
}

/** Hands the page's answer to the assistant, which waits for it in its own program. */
export function answerTool(toolCallId: string, output: unknown) {
  db().insert(localAnswer).values({ toolCall: toolCallId, output }).onConflictDoNothing().run();
}

const secondsToAnswer = 120;

/** Waits for the page as long as LittleDB does, and gives the same answer when nobody replies. */
export async function pageAnswer(toolCallId: string, signal?: AbortSignal): Promise<unknown> {
  for (const until = Date.now() + secondsToAnswer * 1000; Date.now() < until && !signal?.aborted;) {
    const row = db().delete(localAnswer).where(eq(localAnswer.toolCall, toolCallId)).returning().get();
    if (row) return row.output;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { error: signal?.aborted ? "The turn was stopped." : `The page did not answer within ${secondsToAnswer} s. The user may have left.` };
}

/** Deletes a person's conversations, files and memory on this computer. Their triggers stop with them. */
export function forgetHere(person: string) {
  db().delete(localMessage).where(sql`substr(${localMessage.session}, 1, ${person.length + 1}) = ${`${person}.`}`).run();
  rmSync(join(assistantFolder, `person-${person}`), { recursive: true, force: true });
  const sessions = join(assistantFolder, "sessions");
  for (const session of listFolder(sessions)) {
    if (session.startsWith(`${person}.`)) rmSync(join(sessions, session), { recursive: true, force: true });
  }
}

function listFolder(folder: string) {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}
