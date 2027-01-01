import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Here } from "../agents/assistant/local.ts";
import { assistantIn, startOf, type SharedRole } from "../agents/assistant/shared.ts";
import { yourApps } from "./built-apps/apps.ts";
import { talkWith } from "./chats.ts";
import { db } from "./db.ts";
import { askerHere } from "./group-answers.ts";
import { forgetInGroups, tellGroups } from "./groups.ts";
import { forgetChats } from "./littledb.ts";
import { forgetNotes, opensMemory, sharedNotes } from "./memory.ts";
import { readersOf, setTeamWriters, setWriters, teamMemory, writersOf, type Reader, type Writer } from "./memory-writers.ts";
import { namesOf } from "./names.ts";
import type { Note } from "./notes.ts";
import { activePerson, listPeople, notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { assistantPerson, sharedAssistant, talk } from "./schema.ts";
import { forgetSkills } from "./skills.ts";
import { removeTriggers } from "./triggers.ts";
import { whoOf } from "./who.ts";

/**
 * An assistant that several people share. Each of them has their own conversation with it, and what it remembers
 * is for all of them. One deployed assistant plays them all: `agents/assistant/shared.ts` tells it which one it is.
 */
export type SharedAssistant = {
  id: string; name: string; does: string; stone: number;
  /** Everyone who has it now. */
  people: Writer[];
  /** All of this team has it, and so does whoever joins the team. Its memory is the team's. */
  team?: string;
  /** Who made it, for as long as they have it. */
  owner?: string;
  /** The only people who can update its memory. Null when everyone who has it can. */
  writers: Writer[] | null;
  may: { update: boolean; change: boolean };
  /** It learned something from others since this person looked, or they never opened it. */
  fresh: boolean;
};

/** What a person fills in to make one. */
export type AssistantForm = Pick<SharedAssistant, "name" | "does" | "stone"> & { people: string[]; team: boolean; writers: string[] | null };

/** Every shared assistant, the oldest first, whoever has it. */
export function everyAssistant() {
  const active = listPeople().filter(({ state }) => state === "active");
  const listed = new Set(db().select().from(assistantPerson).all().map(({ assistant, person }) => `${assistant}/${person}`));
  return db().select().from(sharedAssistant).orderBy(asc(sharedAssistant.createdAt)).all().map(({ createdAt: _, team, owner, ...rest }) => {
    const people = active.filter(each => team === null ? listed.has(`${rest.id}/${each.id}`) : each.team === team).map(({ id, name }) => ({ id, name }));
    const known = { ...rest, people, ...team !== null && { team }, ...people.some(({ id }) => id === owner) && { owner: owner! } };
    const memory = notesOfAssistant(known);
    return { ...known, writers: writersOf(memory, team === null ? people : readersOf(memory)) };
  });
}

/** The shared assistants this person has. `learned` says when each set of notes last changed. */
export function assistantsOf(person: Person, learned = new Map<string, number>()): SharedAssistant[] {
  const looked = new Map(db().select().from(talk).where(eq(talk.person, person.id)).all().map(({ assistant, looked }) => [assistant, looked?.getTime()]));
  return everyAssistant().filter(({ people }) => people.some(({ id }) => id === person.id)).map(assistant => {
    const { id, team, owner, writers } = assistant;
    const memory = notesOfAssistant(assistant);
    const seen = looked.get(id);
    return {
      ...assistant,
      may: {
        update: team === undefined ? !writers || writers.some(({ id }) => id === person.id) : teamMemory(person, memory).may,
        // Without its owner, it belongs to everyone who has it.
        change: owner === undefined || owner === person.id || person.role === "admin",
      },
      fresh: seen === undefined || seen < (learned.get(memory) ?? 0),
    };
  });
}

/** One of them, for a request that names it. */
export function assistantOf(person: Person, id: string) {
  const found = assistantsOf(person).find(each => each.id === id);
  if (!found) throw new Refused(404, "You don't have this assistant any more.");
  return found;
}

const notesStart = "assistant-";
/** The name of the notes it reads, where another assistant has the name of a team's. */
export const notesOfAssistant = ({ id, team }: Pick<SharedAssistant, "id" | "team">) => team === undefined ? `${notesStart}${id}` : notesOf(team);
/** No team can be called like this, so nobody gets an assistant's notes through a team. */
export const isAssistantNotes = (notes: string) => notes.toLowerCase().startsWith(notesStart);

/** What the assistant is told about itself. `knows` is for a turn that can't open its notes. */
export function roleOf({ name, does }: Pick<SharedAssistant, "name" | "does">, knows?: string[] | null): SharedRole {
  return { name, does, ...knows !== undefined ? { knows } : opensMemory() && { tellsLater: true } };
}

/** Who can update the shared memory of a conversation instead of this person. Undefined when they can themselves. */
export function writersInstead(person: Person, assistant?: SharedAssistant) {
  const { may, writers } = assistant ? { may: assistant.may.update, writers: assistant.writers } : teamMemory(person, notesOf(person.team));
  return may || !writers ? undefined : namesOf(writers);
}

/** An assistant for a person who asks it, and who can update its memory if they can't. In a group chat they may not have it themselves. */
export function askedBy(person: Person, id: string) {
  const assistant = assistantsOf(person).find(each => each.id === id);
  if (assistant) return { assistant, writers: writersInstead(person, assistant) };
  const other = everyAssistant().find(each => each.id === id);
  return other && { assistant: other, writers: namesOf(other.writers ?? other.people) || "the people who share you" };
}

/** Who answers in a conversation on this computer, and which shared notes it has there. The assistant asks this for every turn. */
export function answersHere(user: string, chat: string): Here {
  const id = assistantIn(chat);
  const there = askerHere(user, id);
  const person = there?.person ?? activePerson(user);
  if (!person) return {};
  const mine = { who: whoOf(person), apps: yourApps(person) };
  if (id === undefined) return { notes: notesOf(person.team), writers: writersInstead(person), ...mine };
  const found = there || assistantsOf(person).some(each => each.id === id) ? askedBy(person, id) : undefined;
  return found ? { notes: notesOfAssistant(found.assistant), shared: { ...roleOf(found.assistant), group: there?.group }, writers: found.writers, by: person.id, ...!there && mine } : {};
}

/** In bytes. The params travel in a token of at most 24,000. */
const mostToSend = 10_000;

/** What it knows, the newest first, as far as it fits into a turn's params beside the `other` part. Null when the app can't open its memory. */
export async function knownBy(person: Person, assistant: SharedAssistant, other?: object) {
  const notes = await sharedNotes(person, notesOfAssistant(assistant));
  if (!notes) return null;
  const known: string[] = [];
  let length = other ? Buffer.byteLength(JSON.stringify(other)) : 0;
  for (const { line, text } of notes) {
    const note = text || line;
    if ((length += Buffer.byteLength(note)) > mostToSend) break;
    known.push(note);
  }
  return known;
}

/** What others taught it since this person looked. From now on they have seen it, unless they are `leaving` and it came just now. */
export async function newsFrom(person: Person, id: string, leaving = false): Promise<Note[]> {
  const assistant = assistantOf(person, id);
  const { looked } = talkWith(person, assistant);
  const now = new Date();
  // To a person who opens it for the first time, everything it knows is new, so nothing stands out.
  const notes = looked && await sharedNotes(person, notesOfAssistant(assistant)) || [];
  const news = notes.filter(({ changedAt, by }) => Date.parse(changedAt) > looked!.getTime() && by !== "You");
  if (!leaving || !news.length) db().update(talk).set({ looked: now }).where(and(eq(talk.person, person.id), eq(talk.assistant, id))).run();
  return news;
}

/** What a person taught it somewhere else, such as in a group chat, is no news to them. */
export async function sawWhatTheyTaught(person: Person, id: string) {
  if (assistantsOf(person).some(each => each.id === id)) await newsFrom(person, id, true);
}

/** Everyone who can be given an assistant, and who updates the memory of an assistant for the whole team. */
export function listColleagues(person: Person) {
  const people: Colleague[] = listPeople().filter(({ state }) => state === "active").map(({ id, name, team }) => ({ id, name, team }));
  return { people, team: teamMemory(person, notesOf(person.team)) };
}
export type Colleague = Reader;

/** Makes one for its owner and these people, or for the owner's whole team. */
export function makeAssistant(owner: Person, { people, team, writers, ...form }: AssistantForm) {
  // It stands in the names of conversations, and nobody can guess it.
  const id = randomBytes(8).toString("hex");
  db().insert(sharedAssistant).values({ ...form, id, owner: owner.id, team: team ? owner.team : null }).run();
  if (!team) addPeople(id, [owner.id, ...people]);
  pickWriters(owner, id, writers);
  return id;
}

function addPeople(id: string, people: string[]) {
  const known = new Set(listPeople().filter(({ state }) => state === "active").map(each => each.id));
  db().insert(assistantPerson).values([...new Set(people)].filter(person => known.has(person)).map(person => ({ assistant: id, person }))).onConflictDoNothing().run();
}

/** Its owner always can. A team's memory is not only this assistant's, so those who can't update it leave this as it is. */
function pickWriters(person: Person, id: string, writers: string[] | null) {
  const { owner = person.id, people, team, may } = assistantOf(person, id);
  if (team === undefined) setWriters(notesOfAssistant({ id }), writers && [owner, ...writers].filter(id => people.some(each => each.id === id)));
  else if (may.update) setTeamWriters(person, notesOfAssistant({ id, team }), writers);
}

/** Changes what it is and who has it. Whether it belongs to a team stays as it was, because its memory would not come along. */
export async function changeAssistant(person: Person, id: string, { people, team: _, writers, ...form }: AssistantForm) {
  const assistant = mayChange(person, id);
  const { team, owner } = assistant;
  db().update(sharedAssistant).set(form).where(eq(sharedAssistant.id, id)).run();
  tellGroups();
  if (team !== undefined) return pickWriters(person, id, writers);
  const stay = new Set([owner ?? person.id, ...people]);
  addPeople(id, [...stay]);
  await takeFrom(id, assistant.people.map(each => each.id).filter(each => !stay.has(each)));
  if (stay.has(person.id)) pickWriters(person, id, writers);
}

function mayChange(person: Person, id: string) {
  const assistant = assistantOf(person, id);
  if (!assistant.may.change) throw new Refused(403, "Only the person who made this assistant can change it.");
  return assistant;
}

/** The person has it no more. When nobody has it, it goes. */
export async function leaveAssistant(person: Person, id: string) {
  const { people, team } = assistantOf(person, id);
  if (team !== undefined) throw new Refused(409, `Everyone in ${team} has this assistant.`);
  if (people.length === 1) return deleteAssistant(person, id);
  await takeFrom(id, [person.id]);
}

async function takeFrom(id: string, people: string[]) {
  if (!people.length) return;
  db().delete(assistantPerson).where(and(eq(assistantPerson.assistant, id), inArray(assistantPerson.person, people))).run();
  await stopWatching(people, [id]);
}

/** What these assistants watched for people who have them no more. The conversations stay, in case they get them back. */
export async function stopWatching(people: string[], assistants: string[]) {
  if (!assistants.length) return;
  const starts = assistants.map(startOf);
  await Promise.all(listPeople().filter(({ id }) => people.includes(id)).map(person =>
    // One that stays runs without the assistant's notes, and the person can remove it on their Watching page.
    removeTriggers(person, chat => starts.some(start => chat.startsWith(start))).catch(error => console.error("A watch could not be removed.", error))));
}

/** Deletes an assistant for everyone: their conversation with it, what it watched, and what only it knew. */
export async function deleteAssistant(person: Person, id: string) {
  const assistant = mayChange(person, id);
  // Also the people who had it once.
  const had = new Set(db().select({ person: talk.person }).from(talk).where(eq(talk.assistant, id)).all().map(({ person }) => person));
  try {
    await Promise.all(listPeople().filter(each => had.has(each.id)).map(async each => {
      await removeTriggers(each, chat => chat.startsWith(startOf(id)));
      await forgetChats(each, startOf(id));
    }));
    await forgetInGroups(id);
    // A team's memory stays with the team.
    if (assistant.team === undefined) {
      await Promise.all([forgetNotes(person, notesOfAssistant(assistant)), forgetSkills(person, assistant)]);
      setWriters(notesOfAssistant(assistant), null);
    }
  } catch (error) {
    console.error("An assistant could not be deleted.", error);
    throw new Refused(502, `${assistant.name} is not deleted yet, because LittleDB did not answer. Try again.`);
  }
  db().delete(talk).where(eq(talk.assistant, id)).run();
  db().delete(sharedAssistant).where(eq(sharedAssistant.id, id)).run();
  tellGroups();
}
