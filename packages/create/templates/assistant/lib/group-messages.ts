import type { UIMessage } from "ai";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { everyAssistant } from "./assistants.ts";
import { db } from "./db.ts";
import { answerNow, ask, goOnAnswering } from "./group-answers.ts";
import { tell } from "./group-live.ts";
import { groupOf, peopleIn } from "./groups.ts";
import type { Writer } from "./memory-writers.ts";
import { listPeople, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { groupMessage, groupPerson } from "./schema.ts";
import { taggedIn } from "./tags.ts";

/** One message in a group chat, the way every page there gets it. */
export type GroupMessage = {
  id: number; at: string;
  /** The message it replies to, or the question that it answers. `person` is missing when an assistant wrote it. */
  about?: { id: number; who: string; person?: string; text: string };
} & (
  /** `person` is missing when they were removed. */
  | { kind: "person"; person?: Writer; text: string }
  /** What an assistant answers `asker`. While it is `answering`, the same message comes again with more in it. */
  | { kind: "answer"; assistant?: { id: string; name: string; stone: number }; asker?: Writer; state: "answering" | "done" | "stopped" | "failed"; parts: UIMessage["parts"] }
);

type Row = typeof groupMessage.$inferSelect;

const removed = "Somebody who was removed", deleted = "An assistant that was deleted";

/** Who wrote each of these, in words. */
export function writersIn() {
  const people = new Map(listPeople().map(({ id, name }) => [id, name]));
  const assistants = new Map(everyAssistant().map(({ id, name, stone }) => [id, { id, name, stone }]));
  const person = (id: string | null): Writer | undefined => id !== null && people.has(id) ? { id, name: people.get(id)! } : undefined;
  const assistant = (id: string | null) => assistants.get(id ?? "");
  return { person, assistant, nameOf: (row: Row) => (row.state === null ? person(row.person)?.name ?? removed : assistant(row.assistant)?.name ?? deleted) };
}

/** Enough of a message to know it again. */
const fewWords = (text: string) => text.length > 200 ? `${text.slice(0, 200)}…` : text;

function messagesFrom(rows: Row[]): GroupMessage[] {
  const { person, assistant, nameOf } = writersIn();
  const known = new Map(rows.map(row => [row.id, row]));
  const others = [...new Set(rows.flatMap(({ replyTo }) => replyTo !== null && !known.has(replyTo) ? replyTo : []))];
  if (others.length) for (const row of db().select().from(groupMessage).where(inArray(groupMessage.id, others)).all()) known.set(row.id, row);
  return rows.map(row => {
    const about = row.replyTo === null ? undefined : known.get(row.replyTo);
    const message = { id: row.id, at: row.at.toISOString(), ...about && { about: { id: about.id, who: nameOf(about), person: about.state === null ? about.person ?? undefined : undefined, text: fewWords(about.text) } } };
    return row.state === null ? { ...message, kind: "person", person: person(row.person), text: row.text }
      : { ...message, kind: "answer", assistant: assistant(row.assistant), asker: person(row.person), state: row.state, parts: answerNow(row.id) ?? row.parts ?? [] };
  });
}

const page = 60;

/** The last messages of a group, or the last ones before `before`. The oldest is first. */
export function messagesOf(person: Person, group: string, before?: number) {
  groupOf(person, group);
  goOnAnswering();
  const rows = db().select().from(groupMessage).where(and(eq(groupMessage.group, group), before === undefined ? undefined : lt(groupMessage.id, before)))
    .orderBy(desc(groupMessage.id)).limit(page + 1).all();
  return { messages: messagesFrom(rows.slice(0, page).reverse()), more: rows.length > page };
}
export type MessagePage = ReturnType<typeof messagesOf>;

/** Shows a message on every open page of the group. */
export function tellMessage(row: Row) {
  tell(peopleIn(row.group).map(({ id }) => id), () => ({ kind: "message", group: row.group, message: messagesFrom([row])[0]! }));
}

type Said = { text: string; replyTo?: number; timeZone?: string };

/** Writes into a group. Every assistant that is tagged in it begins to answer. */
export function say(person: Person, id: string, { text, replyTo, timeZone }: Said) {
  const { assistants } = groupOf(person, id);
  const about = replyTo === undefined ? undefined : db().select().from(groupMessage).where(and(eq(groupMessage.id, replyTo), eq(groupMessage.group, id))).get();
  if (replyTo !== undefined && !about) throw new Refused(404, "The message you reply to is not here any more.");
  const row = db().insert(groupMessage).values({ group: id, person: person.id, text, replyTo: about?.id ?? null, at: new Date() }).returning().get();
  markRead(person, id, row.id);
  tellMessage(row);
  for (const assistant of taggedIn(text, assistants)) ask(row, assistant.id, timeZone);
  return messagesFrom([row])[0]!;
}

/** The person has read a group up to this message. */
export function markRead(person: Person, group: string, message: number) {
  db().update(groupPerson).set({ seen: sql`max(${groupPerson.seen}, ${message})` }).where(and(eq(groupPerson.group, group), eq(groupPerson.person, person.id))).run();
}
