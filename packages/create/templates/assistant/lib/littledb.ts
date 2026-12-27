import { randomUUID } from "node:crypto";
import { littleDBFromEnv } from "@little-stack/littledb";
import { signUserToken, type SignUserTokenOptions } from "@little-stack/littledb/agents/server";
import { signAppToken } from "./app-token.ts";
import type { Place } from "./assistant.ts";
import { forgetHere } from "./local.ts";
import { chatsOf, notesOf, type Person } from "./people.ts";
import { memoryRoles } from "./roles.ts";

/** The deployed assistant, or null while the app runs on its own. */
export function connection() {
  const { NEXT_PUBLIC_AGENT_URL: address, LITTLEDB_USER_SECRET: secret } = process.env;
  if (!address || !secret) return null;
  const id = /^https:\/\/[^/?#]+\/c\/([\w-]{1,100})\/?$/u.exec(address)?.[1];
  if (!id) throw new Error("NEXT_PUBLIC_AGENT_URL must be the address LittleDB shows for the agent. It ends in /c/lc_…");
  return { url: address.replace(/\/$/u, ""), id, secret };
}

/** What the browser needs to know to talk to the assistant. */
export function place(): Place {
  const agent = connection();
  if (agent) return { kind: "deployed", url: agent.url, feedback: !littleDBFromEnv().offline };
  return { kind: process.env.LOCAL_AGENT_URL ? "local" : "none", url: "/api/agent", feedback: false };
}

/**
 * Tells LittleDB who is talking. Role and team come from this app's database, never from the browser.
 * The assistant uses them to choose which memories this person can read and change. Their time zone comes
 * from the browser, for "remind me at 9". `appToken` is their key to this app's MCP server, `app/api/mcp`.
 * `helpers` is what `agents/assistant/helpers.ts` needs. Your project team can read both in the turn's trace.
 */
export async function userToken(person: Person, timeZone?: string) {
  if (!connection()) return null;
  chatsOf(person); // Notices other team notes before a conversation starts on them.
  return sign(person, { timeZone, appToken: signAppToken(person.id), helpers: await helperAccess(person, timeZone) });
}

/** Lets the assistant start conversations with helpers for this person. A helper gets no such key, so it has no helpers. */
export async function helperAccess(person: Person, timeZone?: string) {
  const agent = connection();
  return agent ? { url: agent.url, token: await sign(person, { timeZone, appToken: signAppToken(person.id) }) } : undefined;
}

function sign(person: Person, params: SignUserTokenOptions["params"]) {
  const { id, secret } = connection()!;
  return signUserToken(secret, {
    user: person.id,
    connection: id,
    keys: { team: notesOf(person.team) },
    roles: memoryRoles(person.role),
    params,
    name: person.name.replace(/\p{Cc}/gu, " ").slice(0, 200) || undefined,
    // Long enough for a slow answer. A blocked person's last token works until it ends.
    expiresInSeconds: 3600,
  });
}

/** Deletes a person's chats, files, triggers, traces and memory. False means LittleDB has not finished: call it again. */
export async function forget(personId: string) {
  forgetHere(personId);
  const agent = connection();
  if (!agent) return true;
  const token = await signUserToken(agent.secret, { user: personId, connection: agent.id, use: "delete", op: randomUUID() });
  try {
    const response = await fetch(`${agent.url}/users/me`, { method: "DELETE", headers: { "x-little-user": token } });
    if (!response.ok) throw new Error(`LittleDB answered ${response.status}.`);
    return (await response.json() as { complete?: boolean }).complete === true;
  } catch (error) {
    console.error("A person could not be deleted in LittleDB.", error);
    return false;
  }
}
