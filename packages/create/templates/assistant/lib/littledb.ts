import { randomUUID } from "node:crypto";
import { littleDBFromEnv } from "@little-stack/littledb";
import { littleAgent, type LittleAgent } from "@little-stack/littledb/agents/client";
import { shareWorkflow as share, signUserToken, type SignUserTokenOptions } from "@little-stack/littledb/agents/server";
import { z } from "zod";
import type { HelperAccess } from "../agents/assistant/helpers.ts";
import type { SharedRole } from "../agents/assistant/shared.ts";
import { signAppToken } from "./app-token.ts";
import type { Place } from "./assistant.ts";
import { notesOfAssistant, roleOf, writersInstead, type SharedAssistant } from "./assistants.ts";
import { company } from "./brand.ts";
import { talkWith } from "./chats.ts";
import { everyChat } from "./every.ts";
import { groupUser } from "./groups.ts";
import { answer } from "./guard.ts";
import { forgetHere } from "./local.ts";
import { notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { memoryRoles, type Sharing } from "./roles.ts";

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

type Talk = { timeZone?: string; assistant?: SharedAssistant };

/**
 * Tells LittleDB who is talking, and with which assistant. Role and team come from this app's database, never from the
 * browser. The assistant uses them to choose which memories this person can read and change. Their time zone comes
 * from the browser, for "remind me at 9". `appToken` is their key to this app's MCP server, `app/api/mcp`. `helpers` is
 * what `agents/assistant/helpers.ts` needs. Your project team can read both in the turn's trace.
 */
export async function userToken(person: Person, talk: Talk = {}) {
  if (!connection()) return null;
  talkWith(person, talk.assistant); // Notices other shared notes before a conversation starts on them.
  return sign(person, talk, await helperAccess(person, talk));
}

/** Lets the assistant start conversations with helpers for this person. A helper gets no such key, so it has no helpers. */
export async function helperAccess(person: Person, talk: Talk = {}): Promise<HelperAccess | undefined> {
  const agent = connection();
  return agent ? { url: agent.url, token: await sign(person, talk) } : undefined;
}

/** Every token for LittleDB is made here. */
async function signed(who: Omit<SignUserTokenOptions, "connection">) {
  const { id, secret } = connection()!;
  return passedOn(await signUserToken(secret, { ...who, connection: id }));
}

/**
 * When several apps share one assistant, none of them should hold the secret that signs for all. Then `LITTLEDB_SIGN_URL`
 * is a service of yours. It knows this app by a secret of its own, and signs for LittleDB what this app may say.
 */
async function passedOn(token: string) {
  const { LITTLEDB_SIGN_URL: url } = process.env;
  if (!url) return token;
  const response = await fetch(url, { method: "POST", headers: { "x-little-user": token } });
  if (!response.ok) throw new Error(`LITTLEDB_SIGN_URL answered ${response.status}.`);
  return response.text();
}

const said = z.object({
  notice: z.object({ text: z.string(), link: z.object({ text: z.string(), url: z.url({ protocol: /^(?:https?|mailto)$/u }) }).optional() }).nullable(),
});
export type Notice = NonNullable<z.infer<typeof said>["notice"]>;

/**
 * What that service wants a person to read above the message box, such as that the team is out of credit. It gets their
 * role in this app, because an admin can do something about it. Without an answer in time there is no notice.
 */
export async function noticeFor({ id: user, role }: Person): Promise<Notice | null> {
  const { LITTLEDB_SIGN_URL: url } = process.env;
  const agent = connection();
  if (!url || !agent) return null;
  const token = await signUserToken(agent.secret, { user, roles: [role], connection: agent.id, expiresInSeconds: 60 });
  return fetch(url, { headers: { "x-little-user": token }, signal: AbortSignal.timeout(3_000) })
    .then(async response => said.parse(await response.json()).notice).catch(() => null);
}

function sign(person: Person, { timeZone, assistant }: Talk, helpers?: HelperAccess) {
  const writers = writersInstead(person, assistant);
  return signed({
    ...whoIs(person, assistant),
    // Without a role, a person reads the shared notes and changes only their own.
    roles: writers ? [] : memoryRoles(person.role),
    params: { company, timeZone, appToken: signAppToken(person.id), helpers, shared: assistant && roleOf(assistant), writers },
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
    user, groups: { team: notes }, name: nameFor(by), roles: writers ? [] : memoryRoles("member"), params: { company, timeZone, shared, writers }, expiresInSeconds: 3600,
  }) });
}

/** This person's assistant, for the app to write to when they are not here. */
export function agentOf(person: Person, timeZone?: string): LittleAgent {
  const agent = connection();
  return agent ? littleAgent(agent.url, { user: async () => (await userToken(person, { timeZone }))! }) : agentHere(person);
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

/**
 * The person as LittleDB knows them. Everyone with the same `team` shares its notes, and the workflows given to it.
 * With a shared assistant, `team` is the name of that assistant's notes.
 */
const whoIs = (person: Person, assistant?: SharedAssistant) => ({
  user: person.id, groups: { team: assistant ? notesOfAssistant(assistant) : notesOf(person.team) }, name: nameFor(person),
});

/** Lets others run a person's workflow as it is now, or nobody else again. LittleDB refuses one that is not theirs. */
export async function shareWorkflow(person: Person, name: string, sharing: Sharing, agents: string[]) {
  const agent = connection();
  if (!agent) throw new Refused(409, "Workflows can be shared once the assistant is in LittleDB.");
  const who = whoIs(person);
  // LittleDB keeps teams apart. "Everyone" is every team of the company, so it says so.
  const to = { me: { people: null }, team: { people: who.groups }, all: { people: "everyone" as const, across: ["team"] } }[sharing];
  const response = await share(agent.url, agent.secret, { ...who, ...to, workflow: name, agents }, { fetch: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-little-user", await passedOn(headers.get("x-little-user")!));
    return fetch(url, { ...init, headers });
  } });
  if (response.ok) return;
  if (response.status === 409) throw new Refused(409, (await response.json() as { error: string }).error);
  if (response.status === 404) throw new Refused(404, "This workflow is not here any more.");
  throw new Refused(502, "LittleDB did not answer. Try again.");
}

/** Deletes a person's conversations whose name starts like this, or those about a group chat. */
export async function forgetChats(user: Person | { id: string }, start: string) {
  const agent = connection();
  if (!agent) return forgetHere(user.id, start);
  const mine = littleAgent(agent.url, { user: await ("team" in user ? sign(user, {}) : signed({ user: user.id })) });
  await Promise.all((await everyChat(mine)).filter(({ id }) => id.startsWith(start)).map(({ id }) => mine.deleteChat(id)));
}

/** Deletes a person's chats, files, triggers, workflows, traces and memory, or those of a group chat. False means LittleDB has not finished: call it again. */
export async function forget(personId: string) {
  forgetHere(personId);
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
