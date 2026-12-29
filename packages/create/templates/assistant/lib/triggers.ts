import { and, eq } from "drizzle-orm";
import { db } from "./db.ts";
import { connection, userToken } from "./littledb.ts";
import type { Person } from "./people.ts";
import { pausedTrigger } from "./schema.ts";

// What the assistant watches for a person goes on while they are away. Here it stops while they are blocked.

/** Pauses every trigger that is on. The person's own pauses stay theirs. */
export async function pauseTriggers(person: Person) {
  await Promise.all((await everyTrigger(person)).filter(({ status }) => status === "armed").map(async ({ id }) => {
    // Noted first, so one that stops just before an error still goes on again later.
    db().insert(pausedTrigger).values({ person: person.id, id }).onConflictDoNothing().run();
    await ask(person, "POST", `/${encodeURIComponent(id)}/pause`);
  }));
}

/** Starts the triggers again that `pauseTriggers` paused. */
export async function resumeTriggers(person: Person) {
  const paused = db().select().from(pausedTrigger).where(eq(pausedTrigger.person, person.id)).all();
  await Promise.all(paused.map(async ({ id }) => {
    await ask(person, "POST", `/${encodeURIComponent(id)}/resume`);
    db().delete(pausedTrigger).where(and(eq(pausedTrigger.person, person.id), eq(pausedTrigger.id, id))).run();
  }));
}

/** Removes what the person had watched in these conversations. */
export async function removeTriggers(person: Person, chosen: (chat: string) => boolean) {
  const triggers = (await everyTrigger(person)).filter(({ chatId }) => chatId && chosen(chatId));
  await Promise.all(triggers.map(({ id }) => ask(person, "DELETE", `/${encodeURIComponent(id)}`)));
}

type Trigger = { id: string; status: string; chatId?: string | null };
type Page = { triggers: Trigger[]; nextCursor: string | null };

async function everyTrigger(person: Person) {
  const all: Trigger[] = [];
  for (let cursor: string | null = ""; cursor !== null;) {
    const page: Page | null = await ask(person, "GET", "", cursor);
    all.push(...page?.triggers ?? []);
    cursor = page?.nextCursor ?? null;
  }
  return all;
}

/** Calls LittleDB as this person, or the assistant that `dev.ts` started. Null means the trigger has ended or is gone. */
async function ask(person: Person, method: "GET" | "POST" | "DELETE", path: string, cursor = "") {
  const agent = connection();
  const { LOCAL_AGENT_URL, LOCAL_AGENT_TOKEN } = process.env;
  if (!agent && !LOCAL_AGENT_URL) return null;
  const url = new URL(`${agent?.url ?? LOCAL_AGENT_URL}/triggers${path}`);
  if (cursor) url.searchParams.set("cursor", cursor);
  if (!agent) url.searchParams.set("user", person.id);
  const response = await fetch(url, {
    method, headers: agent ? { "x-little-user": (await userToken(person))! } : { authorization: `Bearer ${LOCAL_AGENT_TOKEN}` },
  });
  if (path && (response.status === 404 || response.status === 409)) return null;
  if (!response.ok) throw new Error(`The assistant answered ${response.status}.`);
  return method === "DELETE" ? null : response.json();
}
