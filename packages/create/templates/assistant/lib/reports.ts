import { setTimeout as pause } from "node:timers/promises";
import { isHelper, jobsIn, reportPrompt } from "../agents/assistant/helper-chat.ts";
import { read, readAlong, resultFrom } from "../agents/assistant/helpers.ts";
import { assistantIn } from "../agents/assistant/shared.ts";
import { assistantOf } from "./assistants.ts";
import { agentOf } from "./littledb.ts";
import type { Person } from "./people.ts";

// The assistant doesn't wait for its helpers while a person is there. The person's page brings their results into the
// conversation, because then the assistant has the page's tools too, such as the one that makes a document. When nobody
// has the page open any more, the app does it here. So the person finds the answer when they come back.

/** In milliseconds. A page that took it and was closed before it sent it keeps it no longer than this. */
const held = 120_000;

type Report = { takenAt?: number; waits?: boolean };
/** Next.js loads this file more than once, so they are kept outside it. */
const reports = (globalThis as { helperReports?: Map<string, Report> }).helperReports ??= new Map();

const reportOf = (person: Person, chat: string, job: string) => {
  const key = `${person.id} ${chat} ${job}`, report = reports.get(key) ?? {};
  reports.set(key, report);
  return report;
};
const agentIn = (person: Person, chat: string, timeZone?: string) => {
  const assistant = assistantIn(chat);
  return agentOf(person, timeZone, assistant === undefined ? undefined : assistantOf(person, assistant));
};

/** True for the one that may bring these results. A person can have the conversation open in several tabs. */
export async function takeReport(person: Person, chat: string, job: string) {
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

async function bring(person: Person, chat: string, id: string, grace: number, timeZone?: string) {
  const agent = agentIn(person, chat, timeZone);
  // The page tells of them the moment the assistant has started them, which can be before its answer is saved.
  let job;
  for (let looks = 0; !job && looks < 5; looks++) {
    if (looks) await pause(1500);
    job = jobsIn(chat, await agent.history(chat)).find(each => each.id === id);
  }
  if (!job) return;
  const results = await Promise.all(job.helpers.map(async each => {
    const answer = await agent.transport().reconnectToStream({ chatId: each.chat });
    return resultFrom(agent, each.chat, each.task, { finished: answer !== null && await read(answer) });
  }));
  await pause(grace);
  // The person stopped all of them, so they want nothing of it.
  if (!results.some(({ answer }) => answer)) return;
  while (await readAlong(agent, chat)) await pause(500);
  if (!await takeReport(person, chat, id)) return;
  for await (const _ of await agent.transport().sendMessages({
    trigger: "submit-message", chatId: chat, messageId: undefined, abortSignal: undefined, messages: [{ id, role: "user", parts: [{ type: "text", text: reportPrompt(job, results) }] }],
  }));
}
