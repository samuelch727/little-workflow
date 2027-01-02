import { setTimeout as pause } from "node:timers/promises";
import { hasStarted, isHelper, jobsIn, reportPrompt } from "../agents/assistant/helper-chat.ts";
import { notHelpers, onThePage, read, resultFrom } from "../agents/assistant/helpers.ts";
import { Calls } from "./calls.ts";
import { withoutPage, workFor } from "./helper-work.ts";
import { agentIn } from "./littledb.ts";
import { activePerson, type Person } from "./people.ts";

// The assistant doesn't wait for its helpers while a person is there. The person's page brings their results into the
// conversation, because then the assistant has the page's tools too, such as the one that makes a document. When nobody
// has the page open any more, the app does it here. So the person finds the answer when they come back.

/** In milliseconds. A page that took it and was closed before it sent it keeps it no longer than this. */
const held = 30_000;
/** In milliseconds. This long the person's page has time for what only it can do. */
const forPage = 20_000;

type Report = { takenAt?: number; waits?: boolean };
/** Next.js loads this file more than once, so they are kept outside it. */
const reports = (globalThis as { helperReports?: Map<string, Report> }).helperReports ??= new Map();

const reportOf = (person: Person, chat: string, job: string) => {
  const key = `${person.id} ${chat} ${job}`, report = reports.get(key) ?? {};
  reports.set(key, report);
  return report;
};

/** True for the one that may bring these results. A person can have the conversation open in several tabs, or be blocked since. */
export async function takeReport(person: Person, chat: string, job: string) {
  if (!activePerson(person.id)) return false;
  const report = reportOf(person, chat, job);
  if (report.takenAt && Date.now() - report.takenAt < held) return false;
  report.takenAt = Date.now();
  return !(await agentIn(person, chat).history(chat)).some(({ id }) => id === job);
}

/** Waits for the helpers, and brings their results when no page does. A page has `grace` milliseconds for it once they are done. */
export function keepReport(person: Person, chat: string, job: string, timeZone?: string, grace = 10_000) {
  const report = reportOf(person, chat, job);
  if (report.waits || isHelper(chat)) return;
  report.waits = true;
  bring(person, chat, job, grace, timeZone)
    .catch(error => console.error("The results of the helpers could not be brought into a conversation.", error))
    .finally(() => { report.waits = false; });
}

/**
 * The person left the page before the assistant had answered this message. What it asks helpers for after that, no page tells
 * the app of. So the app goes on with it.
 */
export async function keepAnswer(person: Person, chat: string, message: string, timeZone?: string, grace?: number) {
  const report = reportOf(person, chat, message), agent = agentIn(person, chat, timeZone);
  if (report.waits) return;
  report.waits = true;
  try {
    for (let looks = 0; looks < 5; looks++) {
      await untilFree(person, chat, timeZone);
      const messages = await agent.history(chat);
      if (messages.some(({ id }) => id === message)) return jobsIn(chat, messages).forEach(({ id }) => keepReport(person, chat, id, timeZone, grace));
      // The message itself is still on its way.
      await pause(1000);
    }
  } finally {
    report.waits = false;
  }
}

/**
 * Reads along until the assistant is done, and does at once what it asks helpers for. While somebody reads, LittleDB waits
 * long for what the page does, so this says when there is no page. What asks the person first waits for them.
 */
async function untilFree(person: Person, chat: string, timeZone?: string) {
  const calls = new Calls();
  const gone = calls.once((_input, { toolCallId }) => withoutPage(person, toolCallId, forPage));
  const agent = agentIn(person, chat, timeZone), tools = Object.fromEntries(onThePage.filter(name => !notHelpers.includes(name)).map(name => [name, gone]));
  for (; ; await pause(500)) {
    const answer = await agent.transport({ tools, runToolsOnReconnect: true }).reconnectToStream({ chatId: chat });
    if (!answer) return;
    await read(calls.watch(answer, (tool, output) => {
      if (tool === "ask_helper" && hasStarted(output)) workFor(person, (output as { helper: string }).helper, timeZone).catch(() => {});
    }));
  }
}

async function bring(person: Person, chat: string, id: string, grace: number, timeZone?: string) {
  const agent = agentIn(person, chat, timeZone);
  // The page tells of them the moment the assistant has started them, which can be before its answer is saved.
  let job;
  for (let looks = 0; !job && looks < 5; looks++) {
    if (looks) await pause(1500);
    job = jobsIn(chat, await agent.history(chat)).find(each => each.id === id);
  }
  if (!job) return;
  const results = await Promise.all(job.helpers.map(async each =>
    resultFrom(agent, each.chat, each.task, { finished: await workFor(person, each.chat, timeZone) })));
  await pause(grace);
  const text = reportPrompt(job, results);
  if (!text) return;
  await untilFree(person, chat, timeZone);
  // A page that took them and was closed before it sent them keeps them for a while only. Somebody who is blocked gets none.
  while (!await takeReport(person, chat, id)) {
    if (!activePerson(person.id) || !jobsIn(chat, await agent.history(chat)).some(each => each.id === id)) return;
    await pause(2000);
  }
  for await (const _ of await agent.transport().sendMessages({
    trigger: "submit-message", chatId: chat, messageId: undefined, abortSignal: undefined, messages: [{ id, role: "user", parts: [{ type: "text", text }] }],
  }));
}
