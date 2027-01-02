import { randomUUID } from "node:crypto";
import { littleDBFromEnv } from "@little-stack/littledb";
import { littleAgent, type LittleAgent } from "@little-stack/littledb/agents/client";
import { shareWorkflow as share, signUserToken, type SignUserTokenOptions } from "@little-stack/littledb/agents/server";
import type { YourApps } from "../agents/assistant/built-apps.ts";
import type { HelperAccess } from "../agents/assistant/helpers.ts";
import { assistantIn, type SharedRole } from "../agents/assistant/shared.ts";
import { signAppToken } from "./app-token.ts";
import type { Place } from "./assistant.ts";
import { assistantOf, notesOfAssistant, roleOf, writersInstead, type SharedAssistant } from "./assistants.ts";
import { company } from "./brand.ts";
import { yourApps } from "./built-apps/apps.ts";
import { talkWith } from "./chats.ts";
import { everyChat } from "./every.ts";
import { groupUser } from "./groups.ts";
import { answer } from "./guard.ts";
import { forgetHere } from "./local.ts";
import { notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { memoryRoles, type Sharing } from "./roles.ts";
import { whoOf } from "./who.ts";

/** The deployed assistant, or null while the app runs on its own. */
export function connection() {
  const { NEXT_PUBLIC_AGENT_URL: address, LITTLEDB_USER_SECRET: secret } = process.env;
  if (!address || !secret) return null;
  const id = /^https?:\/\/[^/?#]+\/c\/([\w-]{1,100})\/?$/u.exec(address)?.[1];
  if (!id) throw new Error("NEXT_PUBLIC_AGENT_URL must be the address LittleDB shows for the agent. It ends in /c/lc_…");
  return { url: address.replace(/\/$/u, ""), id, secret };
}

/** What the browser needs to know to talk to the assistant. */
export function place(): Place {
  const agent = connection();
  if (agent) return { kind: "deployed", url: agent.url, feedback: !littleDBFromEnv().offline };
  return { kind: process.env.LOCAL_AGENT_URL ? "local" : "none", url: "/api/agent", feedback: false };
}

type Talk = {
  timeZone?: string; assistant?: SharedAssistant;
  /** Their page asks, and it brings the results of helpers that the assistant doesn't wait for. */
  here?: boolean;
};

/**
 * Tells LittleDB who is talking, and with which assistant. Role and team come from this app's database, never from the
 * browser. The assistant uses them to choose which memories this person can read and change. Their time zone comes
 * from the browser, for "remind me at 9". `appToken` is their key to this app's MCP server, `app/api/mcp`. `helpers` is
 * what `agents/assistant/helpers.ts` needs. Your project team can read both in the turn's trace.
 */
export async function userToken(person: Person, talk: Talk = {}) {
  if (!connection()) return null;
  talkWith(person, talk.assistant); // Notices other shared notes before a conversation starts on them.
  const apps = yourApps(person);
  return sign(person, talk, { helpers: await helperAccess(person, talk, apps), apps });
}

/**
 * Lets the assistant start conversations with helpers for this person. A helper gets no such key, so it has no helpers.
 * It hears of their apps only because it then begins with the same text, which the model provider has in its cache.
 */
export async function helperAccess(person: Person, talk: Talk = {}, apps?: YourApps): Promise<HelperAccess | undefined> {
  const agent = connection();
  return agent ? { url: agent.url, token: await sign(person, talk, { apps }), ...talk.here && { here: true } } : undefined;
}

function signed(who: Omit<SignUserTokenOptions, "connection">) {
  const { id, secret } = connection()!;
  return signUserToken(secret, { ...who, connection: id });
}

function sign(person: Person, { timeZone, assistant }: Talk, more: { helpers?: HelperAccess; apps?: YourApps } = {}) {
  const writers = writersInstead(person, assistant);
  return signed({
    ...whoIs(person, assistant),
    // Without a role, a person reads the shared notes and changes only their own.
    roles: writers ? [] : memoryRoles(person.role),
    params: { company, who: whoOf(person), timeZone, appToken: signAppToken(person.id), shared: assistant && roleOf(assistant), writers, ...more },
    // Long enough for a slow answer. The last token of a person who is blocked, or taken off an assistant's list, works until it ends.
    expiresInSeconds: 3600,
  });
}

type InGroup = {
  /** Who asks. */
  by: Person;
  notes: string; shared: SharedRole; writers?: string; timeZone?: string;
};

/**
 * An assistant in a group chat, for the app to ask. LittleDB sees the group as a user of its own, so nothing that is only
 * for one person is in it: no memory, no conversation, no key. The name is that of the person who asks, so a memory says who taught it.
 */
export async function groupAgent(group: string, { by, notes, shared, writers, timeZone }: InGroup): Promise<LittleAgent> {
  const agent = connection();
  const user = groupUser(group);
  if (!agent) return agentHere({ id: user });
  return littleAgent(agent.url, { user: () => signed({
    user, groups: groupsOf(notes), name: nameFor(by), roles: writers ? [] : memoryRoles("member"), params: { company, timeZone, shared, writers }, expiresInSeconds: 3600,
  }) });
}

/** This person's assistant, for the app to write to when they are not here. */
export function agentOf(person: Person, timeZone?: string, assistant?: SharedAssistant): LittleAgent {
  const agent = connection();
  return agent ? littleAgent(agent.url, { user: async () => (await userToken(person, { timeZone, assistant }))! }) : agentHere(person);
}

/** The one that this conversation of theirs is with. */
export function agentIn(person: Person, chat: string, timeZone?: string) {
  const assistant = assistantIn(chat);
  return agentOf(person, timeZone, assistant === undefined ? undefined : assistantOf(person, assistant));
}

/** The assistant on this computer, called as LittleDB is. */
function agentHere(user: Person | { id: string }) {
  return littleAgent("http://localhost", { user: user.id, fetch: async (input, init) => {
    const { localAgent } = await import("./local-agent.ts");
    const request = new Request(input, init);
    return answer(() => localAgent(request, user, new URL(request.url).pathname.split("/").slice(1)));
  } });
}

const nameFor = ({ name }: Person) => name.replace(/\p{Cc}/gu, " ").slice(0, 200) || undefined;

/** Everybody who uses this app, as one group in LittleDB. What is for the whole company belongs to it, and only an admin changes that. */
export const everyone = { company: "main" };
/** Where a conversation belongs in LittleDB. A team keeps its notes and skills to itself, and it is always inside the company. */
export const groupsOf = (team: string) => ({ ...everyone, team });

/**
 * The person as LittleDB knows them. Everyone with the same `team` shares its notes and skills, and the workflows given
 * to it. With a shared assistant, `team` is the name of that assistant's notes.
 */
const whoIs = (person: Person, assistant?: SharedAssistant) => ({
  user: person.id, groups: groupsOf(assistant ? notesOfAssistant(assistant) : notesOf(person.team)), name: nameFor(person),
});

/** Lets others run a person's workflow as it is now, or nobody else again. LittleDB refuses one that is not theirs. */
export async function shareWorkflow(person: Person, name: string, sharing: Sharing, agents: string[]) {
  const agent = connection();
  if (!agent) throw new Refused(409, "Workflows can be shared once the assistant is in LittleDB.");
  const who = whoIs(person);
  // LittleDB keeps teams apart. "Everyone" is every team of the company, so it says so.
  const to = { me: { people: null }, team: { people: who.groups }, all: { people: "everyone" as const, across: ["team"] } }[sharing];
  const response = await share(agent.url, agent.secret, { ...who, ...to, workflow: name, agents });
  if (response.ok) return;
  if (response.status === 409) throw new Refused(409, (await response.json() as { error: string }).error);
  if (response.status === 404) throw new Refused(404, "This workflow is not here any more.");
  throw new Refused(502, "LittleDB did not answer. Try again.");
}

/** An answer goes on when its page is closed, so it ends first. */
async function leaveHere(person: string, start?: string) {
  const { stopHere } = await import("./local-agent.ts");
  await stopHere(`${person}.${start ?? ""}`);
  forgetHere(person, start);
}

/** Deletes a person's conversations whose name starts like this, or those about a group chat. */
export async function forgetChats(user: Person | { id: string }, start: string) {
  const agent = connection();
  if (!agent) return leaveHere(user.id, start);
  const mine = littleAgent(agent.url, { user: await ("team" in user ? sign(user, {}) : signed({ user: user.id })) });
  await Promise.all((await everyChat(mine)).filter(({ id }) => id.startsWith(start)).map(({ id }) => mine.deleteChat(id)));
}

/** Deletes a person's chats, files, triggers, workflows, traces and memory, or those of a group chat. False means LittleDB has not finished: call it again. */
export async function forget(personId: string) {
  await leaveHere(personId);
  const agent = connection();
  if (!agent) return true;
  const token = await signed({ user: personId, use: "delete", op: randomUUID() });
  try {
    const response = await fetch(`${agent.url}/users/me`, { method: "DELETE", headers: { "x-little-user": token } });
    if (!response.ok) throw new Error(`LittleDB answered ${response.status}.`);
    return (await response.json() as { complete?: boolean }).complete === true;
  } catch (error) {
    console.error("A person could not be deleted in LittleDB.", error);
    return false;
  }
}
