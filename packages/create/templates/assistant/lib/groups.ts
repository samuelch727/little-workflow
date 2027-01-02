import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, max } from "drizzle-orm";
import { startOf } from "../agents/assistant/shared.ts";
import { assistantsOf, everyAssistant, notesOfAssistant } from "./assistants.ts";
import { db } from "./db.ts";
import { stopAnswers } from "./group-answers.ts";
import { tell } from "./group-live.ts";
import { forget, forgetChats } from "./littledb.ts";
import type { Writer } from "./memory-writers.ts";
import { listPeople, type Person } from "./people.ts";
import { newChat } from "./places.ts";
import { Refused } from "./refused.ts";
import { groupAssistant, groupChat, groupMessage, groupPerson } from "./schema.ts";

/**
 * A chat of several people, as one of them sees it. This app keeps what they write, in `group-messages.ts`. The
 * assistants in it answer when somebody tags them, in `group-answers.ts`.
 */
export type Group = {
  id: string; name: string;
  people: Writer[];
  assistants: GroupAssistant[];
  /** Whether this person can delete it for everyone. */
  may: { delete: boolean };
  /** The last message that somebody else wrote, and the last one this person has read. */
  last: number; seen: number;
};

/** An assistant that is in a group. Not everyone there has to have it. `update` says whether this person can update its memory. */
export type GroupAssistant = { id: string; name: string; stone: number; update: boolean };

/** What a person fills in to make one. */
export type GroupForm = { name: string; people: string[]; assistants: string[] };

/** The group chats this person is in, the newest first. */
export function groupsOf(person: Person): Group[] {
  const mine = db().select().from(groupPerson).innerJoin(groupChat, eq(groupChat.id, groupPerson.group))
    .where(eq(groupPerson.person, person.id)).orderBy(desc(groupChat.createdAt)).all();
  if (!mine.length) return [];
  const active = new Map(listPeople().filter(({ state }) => state === "active").map(({ id, name }) => [id, { id, name }]));
  const people = Map.groupBy(db().select().from(groupPerson).orderBy(asc(groupPerson.addedAt)).all(), ({ group }) => group);
  const inside = Map.groupBy(db().select().from(groupAssistant).all(), ({ group }) => group);
  const updates = new Set(assistantsOf(person).filter(({ may }) => may.update).map(({ id }) => id));
  const assistants = everyAssistant();
  // An answer counts once it is finished.
  const last = new Map(db().select({ group: groupMessage.group, id: max(groupMessage.id) }).from(groupMessage)
    .where(or(and(isNull(groupMessage.state), or(isNull(groupMessage.person), ne(groupMessage.person, person.id))), and(isNotNull(groupMessage.state), ne(groupMessage.state, "answering"))))
    .groupBy(groupMessage.group).all().map(({ group, id }) => [group, id ?? 0]));
  return mine.map(({ group_chat: { id, name, owner }, group_person: { seen } }) => {
    const members = (people.get(id) ?? []).flatMap(({ person }) => active.get(person) ?? []);
    const has = new Set(inside.get(id)?.map(({ assistant }) => assistant));
    return {
      id, name, people: members, seen, last: last.get(id) ?? 0,
      assistants: assistants.filter(({ id }) => has.has(id)).map(({ id, name, stone }) => ({ id, name, stone, update: updates.has(id) })),
      // Without the person who made it, it belongs to everyone in it.
      may: { delete: owner === person.id || !members.some(({ id }) => id === owner) },
    };
  });
}

/** One of them, for a request that names it. */
export function groupOf(person: Person, id: string) {
  const found = groupsOf(person).find(each => each.id === id);
  if (!found) throw new Refused(404, "You are not in this group chat any more.");
  return found;
}

/** Everyone in a group who can use the app now. */
export function peopleIn(group: string) {
  const members = new Set(db().select().from(groupPerson).where(eq(groupPerson.group, group)).all().map(({ person }) => person));
  return listPeople().filter(({ id, state }) => state === "active" && members.has(id));
}

/** Gives these people's open pages their group chats anew. Without `people`, everyone's. */
export function tellGroups(people = listPeople().filter(({ state }) => state === "active")) {
  for (const person of people) tell([person.id], () => ({ kind: "groups", groups: groupsOf(person) }));
}

/** Anyone can make a group chat, with everyone here and with the assistants they have. */
export function makeGroup(owner: Person, { name, people, assistants }: GroupForm) {
  const id = randomBytes(8).toString("hex");
  db().insert(groupChat).values({ id, name, owner: owner.id }).run();
  addPeople(id, [owner.id, ...people]);
  addAssistants(id, owner, assistants);
  tellGroups(peopleIn(id));
  return id;
}

function addPeople(group: string, people: string[]) {
  const known = new Set(listPeople().filter(({ state }) => state === "active").map(({ id }) => id));
  const rows = [...new Set(people)].filter(person => known.has(person)).map(person => ({ group, person, addedAt: new Date() }));
  if (rows.length) db().insert(groupPerson).values(rows).onConflictDoNothing().run();
}

/** Only one that this person has. The others can ask it here from now on, and hear what it knows. */
function addAssistants(group: string, person: Person, assistants: string[]) {
  const rows = assistantsOf(person).filter(({ id }) => assistants.includes(id)).map(each => ({ group, assistant: each.id, chat: newChat(each.id), notes: notesOfAssistant(each) }));
  if (rows.length) db().insert(groupAssistant).values(rows).onConflictDoNothing().run();
}

/** Everyone in it can change it: its name, who is in it, and which assistants. */
export function changeGroup(person: Person, id: string, { name, people, assistants }: GroupForm) {
  const before = groupOf(person, id);
  const were = peopleIn(id);
  db().update(groupChat).set({ name }).where(eq(groupChat.id, id)).run();
  const gone = before.people.map(({ id }) => id).filter(each => each !== person.id && !people.includes(each));
  if (gone.length) db().delete(groupPerson).where(and(eq(groupPerson.group, id), inArray(groupPerson.person, gone))).run();
  for (const person of gone) void stopAnswers(id, { person });
  addPeople(id, people);
  const out = before.assistants.map(({ id }) => id).filter(each => !assistants.includes(each));
  if (out.length) db().delete(groupAssistant).where(and(eq(groupAssistant.group, id), inArray(groupAssistant.assistant, out))).run();
  addAssistants(id, person, assistants);
  tellGroups([...new Map([...were, ...peopleIn(id)].map(each => [each.id, each])).values()]);
}

/** The person hears nothing more from it. When nobody is left, it goes. */
export async function leaveGroup(person: Person, id: string) {
  groupOf(person, id);
  if (isAlone(person, id)) return deleteGroup(person, id);
  db().delete(groupPerson).where(and(eq(groupPerson.group, id), eq(groupPerson.person, person.id))).run();
  void stopAnswers(id, { person: person.id });
  tellGroups([person, ...peopleIn(id)]);
}

const isAlone = (person: Pick<Person, "id">, group: string) => db().select().from(groupPerson).where(eq(groupPerson.group, group)).all().every(each => each.person === person.id);

/** Deletes a group for everyone, with everything that was said there. */
export async function deleteGroup(person: Person, id: string) {
  const { name, may } = groupOf(person, id);
  if (!may.delete) throw new Refused(403, "Only the person who made this group chat can delete it.");
  if (!await clear(id)) throw new Refused(502, `${name} is not deleted yet, because LittleDB did not answer. Try again.`);
}

/** False when LittleDB has not deleted all of it. */
async function clear(id: string) {
  await stopAnswers(id);
  const asked = db().select().from(groupMessage).where(and(eq(groupMessage.group, id), isNotNull(groupMessage.state))).limit(1).get();
  if (asked && !await forget(groupUser(id))) return false;
  const people = peopleIn(id);
  db().delete(groupChat).where(eq(groupChat.id, id)).run();
  tellGroups(people);
  return true;
}

/** Deletes the groups where only this person is left, before they are removed. False when LittleDB has not deleted all of them. */
export async function leaveAlone(person: Person) {
  const alone = db().select().from(groupPerson).where(eq(groupPerson.person, person.id)).all().filter(({ group }) => isAlone(person, group));
  return (await Promise.all(alone.map(({ group }) => clear(group)))).every(Boolean);
}

/** Deletes what an assistant was told in group chats. What it answered there stays for the people in them. */
export async function forgetInGroups(assistant: string) {
  const groups = db().select().from(groupAssistant).where(eq(groupAssistant.assistant, assistant)).all().map(({ group }) => group);
  await Promise.all(groups.map(async group => {
    await stopAnswers(group, { assistant });
    await forgetChats({ id: groupUser(group) }, startOf(assistant));
  }));
}

const userStart = "group-";
/** To LittleDB a group is a person of its own, so nobody's personal memory and no conversation of theirs is in it. */
export const groupUser = (group: string) => `${userStart}${group}`;
export const groupIn = (user: string) => user.startsWith(userStart) ? user.slice(userStart.length) : undefined;
