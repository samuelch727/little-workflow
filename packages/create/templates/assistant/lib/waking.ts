import { UIDataError } from "@little-ui/ai-sdk";
import { and, eq } from "drizzle-orm";
import { wokenMessage, wokenPrompt } from "../agents/assistant/live.ts";
import { talkWith } from "./chats.ts";
import { db } from "./db.ts";
import { findFunction, lastPlanned, runFunction } from "./functions.ts";
import { agentOf } from "./littledb.ts";
import { findPage } from "./pages.ts";
import { activePerson, type Person } from "./people.ts";
import { pageWake } from "./schema.ts";
import { readFor } from "./sources.ts";

// While a person lets a page wake their assistant, its functions run here too, also when nobody has the page open. One with
// a schedule runs only by that, in `schedules.ts`, and here is only looked at what it found.

/** In milliseconds. How often it looks. */
const pace = 60_000;
/** One page wakes one person's assistant at most this often. */
const rest = 3_600_000;

const shared = globalThis as { looking?: ReturnType<typeof setInterval> };

/** `instrumentation.ts` calls this once, when the app starts. */
export function keepLooking() {
  shared.looking ??= setInterval(() => void lookOnce(), pace);
}

/** Runs the functions of every page that is switched on, side by side. */
export async function lookOnce() {
  const on = db().select().from(pageWake).where(eq(pageWake.on, true)).all();
  await Promise.all(on.map(each => look(each).catch(error => console.error("A page could not look whether to wake its assistant.", error))));
}

async function look({ person: who, page: id, wokeAt, timeZone }: typeof pageWake.$inferSelect) {
  const person = activePerson(who);
  const page = person && findPage(person, id);
  if (!page) return;
  const here = and(eq(pageWake.person, who), eq(pageWake.page, id));
  const found = await Promise.all(page.runs.map(async run => {
    const fn = run.wakes && findFunction(person, run.id);
    if (!fn) return [];
    const { when } = run.wakes!;
    // One that runs for each person apart has a schedule only for the page's owner.
    if (fn.schedule && (!fn.perPerson || page.owner.me)) {
      if (page.paused) return [];
      const last = lastPlanned(fn, page.owner.id);
      if (last && last.error !== null) throw new UIDataError(last.error, 502);
      // What it finds at a set time, such as every morning, is news each time.
      return last?.wake ? { when, found: last.wake, news: "at" in fn.schedule && last.plannedAt! > (wokeAt ?? 0) } : [];
    }
    const { answer } = await runFunction(fn, JSON.parse(fn.input), person, readFor(person)) as { answer: { wake?: unknown } };
    return answer.wake ? { when, found: answer.wake, news: false } : [];
  })).catch(error => { if (!(error instanceof UIDataError)) throw error; });
  // A function that failed knows neither. When a server that is off should wake somebody, the function says so in `wake`.
  if (!found) return;
  const now = found.flat();
  if (!now.length) return void db().update(pageWake).set({ told: false }).where(here).run();
  // It tells of a thing once, and of the next one when it has rested.
  const news = now.some(({ news }) => news);
  if (!news && wokeAt && Date.now() - wokeAt.getTime() < rest) return;
  if (!db().update(pageWake).set({ told: true, wokeAt: new Date() }).where(news ? here : and(here, eq(pageWake.told, false))).run().changes) return;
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
