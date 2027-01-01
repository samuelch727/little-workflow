import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { UIMessage } from "ai";
import { asc, desc, eq, max, min, sql } from "drizzle-orm";
import { watchTool } from "../agents/assistant/app-words.ts";
import type { TriggerAnswer } from "../agents/assistant/local.ts";
import { dataFolder, db } from "./db.ts";
import { filesOf } from "./files.ts";
import { localAnswer, localFile, localMessage, localName } from "./schema.ts";

// What the app keeps itself while the assistant runs on this computer. LittleDB does this for a deployed assistant.
// A conversation is called `<person>.<chat>`, such as `ada.main`.

export const assistantFolder = join(dataFolder, "assistant");

/** A message a trigger caused says which one, so the page can show why it is there. One whose answer the person stopped says that, as on LittleDB. */
type LocalMessage = UIMessage<{ trigger?: { id: string; label?: string }; littledb?: { stopped: true } } | undefined>;

export function saveMessage(session: string, message: UIMessage) {
  db().insert(localMessage).values({ id: message.id, session, message, at: new Date() })
    .onConflictDoUpdate({ target: localMessage.id, set: { message }, setWhere: eq(localMessage.session, session) }).run();
}

/** The person stopped the answer to this message, and gave it up. When they send it again, it has no such mark. */
export function markStopped(session: string, id: string) {
  const message = messagesIn(session).find(message => message.id === id);
  if (message) saveMessage(session, { ...message, metadata: { littledb: { stopped: true } } });
}

/** Saves what the assistant wrote on its own, after a trigger. */
export function saveTriggerAnswer({ session, trigger, label, text, signIn }: TriggerAnswer) {
  const message: LocalMessage = {
    id: randomUUID(), role: "assistant", parts: [...signIn ? [{ type: `tool-${watchTool}` as const, toolCallId: signIn.call, state: "output-available" as const, input: signIn.input, output: signIn.output }] : [], { type: "text", text }],
    metadata: { trigger: { id: trigger, ...label && { label } } },
  };
  saveMessage(session, message);
}

/**
 * A conversation in the form LittleDB gives it. There a trigger's turn starts with a message that nobody wrote,
 * and `startedBy` on it says so.
 */
export function loadChat(session: string): UIMessage[] {
  return messagesOf(session).all().flatMap(({ message, at }) => {
    const { metadata, ...answer } = message as LocalMessage;
    if (!metadata?.trigger) return message;
    const startedBy = { kind: "trigger", id: `${metadata.trigger.id}.${chatOf(session)}`, at: at.toISOString() };
    return [{ id: `${answer.id}-start`, role: "user", parts: [], metadata: { littledb: { startedBy } } }, answer];
  });
}

/** Everything that was written in a conversation, the oldest first. */
export const messagesIn = (session: string) => messagesOf(session).all().map(({ message }) => message);

const chatOf = (session: string) => session.slice(session.indexOf(".") + 1);
const messagesOf = (session: string) => db().select().from(localMessage).where(eq(localMessage.session, session)).orderBy(asc(localMessage.at), sql`rowid`);
const ofPerson = (person: string, { session }: typeof localMessage | typeof localName | typeof localFile = localMessage, start = "") => sql`substr(${session}, 1, ${person.length + 1 + start.length}) = ${`${person}.${start}`}`;

/** A person's conversations, the newest first. A turn is counted when it has an answer. */
export function listChats(person: string) {
  const { session, at, message } = localMessage;
  const turns = sql`sum(json_extract(${message}, '$.role') = 'assistant')`.mapWith(Number);
  const chats = db().select({ session, begun: min(at), changed: max(at), turns }).from(localMessage).where(ofPerson(person)).groupBy(session).orderBy(desc(min(at))).all();
  const names = new Map(db().select().from(localName).where(ofPerson(person, localName)).all().map(({ session, name }) => [session, name]));
  return chats.map(({ session, begun, changed, turns }) => {
    const { message } = messagesOf(session).limit(1).get()!;
    const text = message.parts.find(part => part.type === "text")?.text ?? filesOf(message)[0]?.filename ?? "";
    return {
      id: chatOf(session), title: names.get(session) ?? text.slice(0, 80), turns,
      createdAt: begun!.toISOString(), updatedAt: changed!.toISOString(),
    };
  });
}

export function nameChat(session: string, name: string) {
  db().insert(localName).values({ session, name }).onConflictDoUpdate({ target: localName.session, set: { name } }).run();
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

/** Deletes a person's conversations on this computer, and their files and memory. Their triggers stop with them. With `start`, only the conversations whose name starts like that. */
export function forgetHere(person: string, start?: string) {
  db().delete(localMessage).where(ofPerson(person, localMessage, start)).run();
  db().delete(localName).where(ofPerson(person, localName, start)).run();
  db().delete(localFile).where(ofPerson(person, localFile, start)).run();
  if (start === undefined) rmSync(join(assistantFolder, `person-${person}`), { recursive: true, force: true });
  const sessions = join(assistantFolder, "sessions");
  for (const session of listFolder(sessions)) {
    if (session.startsWith(`${person}.${start ?? ""}`)) rmSync(join(sessions, session), { recursive: true, force: true });
  }
}

/** The names in a folder, and none while nothing was saved there. */
export function listFolder(folder: string, recursive = false) {
  try {
    return readdirSync(/* turbopackIgnore: true */ folder, { recursive, encoding: "utf8" });
  } catch {
    return [];
  }
}
