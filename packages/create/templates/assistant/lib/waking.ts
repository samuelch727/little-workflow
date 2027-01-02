import { and, eq } from "drizzle-orm";
import { wokenMessage, wokenPrompt } from "../agents/assistant/live.ts";
import { talkWith } from "./chats.ts";
import { db } from "./db.ts";
import { foundIn } from "./found.ts";
import { agentOf } from "./littledb.ts";
import type { Person } from "./people.ts";
import { keepDoing, lookAtEach, pageFor } from "./rounds.ts";
import { pageWake } from "./schema.ts";

// While a person lets a page wake their assistant, its functions run here too, also when nobody has the page open.

/** In milliseconds. How often it looks. */
const pace = 60_000;
/** One page wakes one person's assistant at most this often. */
const rest = 3_600_000;

const shared = globalThis as { looking?: ReturnType<typeof setInterval> };

/** `instrumentation.ts` calls this once, when the app starts. */
export function keepLooking() {
  shared.looking ??= keepDoing(lookOnce, pace);
}

/** Runs the functions of every page that is switched on. */
export async function lookOnce() {
  await lookAtEach(db().select({ person: pageWake.person, page: pageWake.page }).from(pageWake).where(eq(pageWake.on, true)).all(), look);
}

async function look({ person: who, page: id }: Pick<typeof pageWake.$inferSelect, "person" | "page">) {
  const its = pageFor(who, id);
  const here = and(eq(pageWake.person, who), eq(pageWake.page, id), eq(pageWake.on, true));
  const row = db().select().from(pageWake).where(here).get();
  if (!its || !row) return;
  const { person, page } = its, { wokeAt, timeZone } = row;
  const says = await foundIn(person, page, "wake", wokeAt);
  const now = says.filter(({ found }) => found);
  // While one of them fails, nobody knows whether it is over.
  if (!now.length) return void (says.every(({ found }) => found === null) && db().update(pageWake).set({ told: false }).where(here).run());
  // It tells of a thing once, and of the next one when it has rested.
  const news = now.some(({ at }) => at && at > (wokeAt ?? 0));
  if (!news && wokeAt && Date.now() - wokeAt.getTime() < rest) return;
  // The functions can take a minute, and somebody can lose the page or switch this off in the meantime.
  if (!pageFor(who, id) || !db().update(pageWake).set({ told: true, wokeAt: new Date() }).where(news ? here : and(here, eq(pageWake.told, false))).run().changes) return;
  try {
    await wake(person, timeZone ?? undefined, wokenPrompt({
      page: id, title: page.title, at: new Date().toISOString(), when: now.map(({ when }) => when).join(", and "), found: now.length > 1 ? now.map(({ when, found }) => ({ when, found })) : now[0]!.found,
    }));
  } catch (error) {
    db().update(pageWake).set({ told: false, wokeAt }).where(here).run();
    throw error;
  }
}

/** Writes into the person's own conversation. The assistant goes on by itself once it has begun. */
async function wake(person: Person, timeZone: string | undefined, text: string) {
  const answer = await agentOf(person, timeZone).transport().sendMessages({
    trigger: "submit-message", chatId: talkWith(person).chat, messageId: undefined, abortSignal: undefined,
    messages: [{ id: wokenMessage(), role: "user", parts: [{ type: "text", text }] }],
  });
  void (async () => { for await (const _ of answer); })().catch(error => console.error("The assistant was woken and could not answer.", error));
}
