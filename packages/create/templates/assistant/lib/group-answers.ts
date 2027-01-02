import { littleDBFromEnv } from "@little-stack/littledb";
import { LittleAgentError, type LittleAgent } from "@little-stack/littledb/agents/client";
import { getToolName, isToolUIPart, readUIMessageStream, type UIMessage } from "ai";
import { and, asc, eq, gt, lt, ne } from "drizzle-orm";
import { asksFirst } from "../agents/assistant/company.ts";
import { groupPrompt } from "../agents/assistant/group.ts";
import { allow as write } from "./allow.ts";
import { askedBy, notesOfAssistant, roleOf, sawWhatTheyTaught } from "./assistants.ts";
import { db } from "./db.ts";
import { tellMessage, writersIn } from "./group-messages.ts";
import { groupIn, groupOf, peopleIn } from "./groups.ts";
import { groupAgent } from "./littledb.ts";
import { namesOf } from "./names.ts";
import { activePerson, type Person } from "./people.ts";
import { newChat } from "./places.ts";
import { Refused } from "./refused.ts";
import { groupAssistant, groupChat, groupMessage } from "./schema.ts";
import { traceOf } from "./trace.ts";

// An assistant answers in a group chat when somebody tags it. The app asks it, reads the answer and gives it to every
// page there, so all of them see it grow, and it goes on when the person who asked is gone.

type Row = typeof groupMessage.$inferSelect;
type Run = {
  group: string; assistant: string; timeZone?: string;
  /** Who asked. What the assistant looks up, it looks up as this person. */
  person: string | null;
  /** The app started again in the middle of it. */
  cutOff: boolean;
  stop: AbortController;
  parts?: UIMessage["parts"];
  trace?: string;
  /** What the assistant asked the person for, until they answer. */
  questions: Map<string, { tool: string; input: unknown; answer: (answer: object) => void }>;
  over: Promise<void>;
};
/** The answers that are being written now, by their message. Next.js loads this file more than once, so they are kept outside it. */
const shared = globalThis as { groupAnswers?: Map<number, Run> };

/** What there is of an answer that is not finished. */
export const answerNow = (message: number) => shared.groupAnswers?.get(message)?.parts;

/** An assistant is tagged in this message. Its answer stands under it at once, and fills up. */
export function ask({ id, group, person }: Row, assistant: string, timeZone?: string) {
  goOnAnswering();
  const answer = db().insert(groupMessage).values({ group, person, assistant, state: "answering", text: "", replyTo: id, at: new Date() }).returning().get();
  tellMessage(answer);
  begin(answer, { timeZone });
}

/** Goes on with what a restart of the app cut off. LittleDB went on with those answers by itself. */
export function goOnAnswering() {
  if (shared.groupAnswers) return;
  shared.groupAnswers = new Map();
  for (const row of db().select().from(groupMessage).where(eq(groupMessage.state, "answering")).orderBy(asc(groupMessage.id)).all()) begin(row, { cutOff: true });
}

/** An assistant answers one question of a group at a time, in their order. */
function begin(row: Row, { timeZone, cutOff = false }: { timeZone?: string; cutOff?: boolean }) {
  const runs = shared.groupAnswers!;
  const { id, group, assistant, person } = row;
  const before = [...runs.values()].filter(run => run.group === group && run.assistant === assistant).at(-1)?.over;
  const run: Run = { group, assistant: assistant ?? "", person, timeZone, cutOff, stop: new AbortController(), questions: new Map(), over: Promise.resolve() };
  run.over = (async () => {
    await before;
    let state: Row["state"] = "done";
    try {
      if (!run.stop.signal.aborted) await answer(row, run);
    } catch (error) {
      state = "failed";
      if (!run.stop.signal.aborted) console.error("An assistant could not answer in a group chat.", error);
    }
    runs.delete(id);
    const parts = run.parts ?? [];
    const text = parts.flatMap(part => part.type === "text" ? part.text : []).join("\n\n");
    if (state === "done" && !text) state = "failed";
    if (run.stop.signal.aborted) state = "stopped";
    // Nothing comes back when the group was deleted.
    const saved = db().update(groupMessage).set({ state, parts, text, trace: run.trace }).where(eq(groupMessage.id, id)).returning().get();
    if (saved) tellMessage(saved);
  })();
  runs.set(id, run);
}

/** As on a page of one person: LittleDB waits a little longer, so a late Allow never writes something the assistant doesn't hear about. */
const secondsToAnswer = 115;

/** In milliseconds. The pages get what is new in an answer about this often. */
const pace = 120;

async function answer(row: Row, run: Run) {
  const question = db().select().from(groupMessage).where(eq(groupMessage.id, row.replyTo ?? 0)).get();
  const asker = row.person && activePerson(row.person);
  const known = asker && row.assistant && askedBy(asker, row.assistant);
  if (!question || !known) throw new Error("Whoever asked, or the assistant, is not here any more.");
  const { assistant, writers } = known;
  const people = namesOf(peopleIn(row.group), 40);
  const { name } = db().select().from(groupChat).where(eq(groupChat.id, row.group)).get()!;
  const agent = await groupAgent(row.group, { by: asker, notes: notesOfAssistant(assistant), shared: { ...roleOf(assistant), group: { name, people } }, writers, timeZone: run.timeZone });
  const transport = agent.transport({ tools: Object.fromEntries(asksFirst.map(tool => [tool, (input, { toolCallId }) => new Promise<object>(answer => {
    run.questions.set(toolCallId, { tool, input, answer });
    setTimeout(() => run.questions.delete(toolCallId), secondsToAnswer * 1000).unref();
  })])) });
  const id = `message-${question.id}`;
  const send = (again: boolean) => {
    const { chat, told } = lineTo(row.group, assistant, again);
    const messages: UIMessage[] = [{ id, role: "user", parts: [{ type: "text", text: promptOf(question, assistant.id, told, run.timeZone) }] }];
    return transport.sendMessages({ trigger: "submit-message", chatId: chat, messageId: undefined, messages, abortSignal: run.stop.signal });
  };
  const goesOn = run.cutOff ? await answerOf(agent, transport, lineTo(row.group, assistant, false).chat, id) : undefined;
  const take = (message: UIMessage) => {
    run.parts = message.parts.map(slim);
    run.trace = traceOf(message);
  };
  if (goesOn && "parts" in goesOn) take(goesOn);
  else {
    const stream = goesOn ?? await send(false).catch(error => {
      // Its conversation can't go on, so it starts a new one, and hears again what was written.
      if (error instanceof LittleAgentError && error.status === 409) return send(true);
      throw error;
    });
    const publish = paced(() => tellMessage(row));
    try {
      for await (const message of readUIMessageStream({ stream, terminateOnError: true })) {
        take(message);
        publish();
      }
    } finally {
      publish.end();
    }
  }
  // Its memory is saved a moment after its last word.
  if (JSON.stringify(run.parts ?? []).includes("/persistent/memory")) setTimeout(() => void sawWhatTheyTaught(asker, assistant.id).catch(() => {}), 2000).unref();
  db().update(groupAssistant).set({ told: question.id }).where(and(eq(groupAssistant.group, row.group), eq(groupAssistant.assistant, assistant.id))).run();
}

/** What became of an answer while the app was away: the rest of it as it comes, all of it, or nothing. */
async function answerOf(agent: LittleAgent, transport: ReturnType<LittleAgent["transport"]>, chatId: string, question: string) {
  const live = await transport.reconnectToStream({ chatId });
  if (live) return live;
  const messages = await agent.history(chatId).catch(() => []);
  const answer = messages[messages.findIndex(({ id }) => id === question) + 1];
  return answer?.role === "assistant" ? answer : undefined;
}

/** What these tools gave back is drawn on the page. */
const drawn = new Set(["show_ui", "edit_ui", ...asksFirst]);

/**
 * What a tool found stays in the app. The pages show only that it was used, and a memory can hold more than somebody
 * asked for. What the assistant thinks goes to everyone in the group, and it can repeat some of that. To keep it from
 * them, leave out the text of the reasoning parts here.
 */
function slim(part: UIMessage["parts"][number]): UIMessage["parts"][number] {
  if (!isToolUIPart(part) || part.state !== "output-available" || drawn.has(getToolName(part))) return part;
  const { error, exitCode } = (part.output ?? {}) as { error?: unknown; exitCode?: unknown };
  return { ...part, output: { ...error !== undefined && { error: true }, ...exitCode !== undefined && { exitCode } } };
}

/** Calls `run` at once and then at most once in `pace`. */
function paced(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined, more = false;
  const call = () => {
    if (timer) return void (more = true);
    run();
    timer = setTimeout(() => {
      timer = undefined;
      if (more) { more = false; call(); }
    }, pace);
  };
  return Object.assign(call, { end: () => clearTimeout(timer) });
}

/** An assistant's conversation about a group. When it would read other shared notes now, a new one takes its place, as in `talkWith`. */
function lineTo(group: string, assistant: { id: string; team?: string }, anew: boolean) {
  const here = and(eq(groupAssistant.group, group), eq(groupAssistant.assistant, assistant.id));
  const notes = notesOfAssistant(assistant);
  db().update(groupAssistant).set({ chat: newChat(assistant.id), notes, told: 0 }).where(anew ? here : and(here, ne(groupAssistant.notes, notes))).run();
  const line = db().select().from(groupAssistant).where(here).get();
  if (!line) throw new Error("The assistant is not in this group chat any more.");
  return line;
}

/** In characters. In a new conversation, an assistant hears this much of what was written before. */
const mostToTell = 40_000;

/** The question, with what was written in the group since the assistant was last asked. */
function promptOf(question: Row, assistant: string, told: number, timeZone?: string) {
  const { nameOf } = writersIn();
  const clock = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone });
  const said = (row: Row) => ({ who: nameOf(row).replace(/\p{Cc}/gu, " "), at: clock.format(row.at), text: row.text });
  const rows = db().select().from(groupMessage).where(and(eq(groupMessage.group, question.group), gt(groupMessage.id, told), lt(groupMessage.id, question.id))).orderBy(asc(groupMessage.id)).all()
    // It knows its own answers, except in a new conversation.
    .filter(row => row.text && (told === 0 || row.state === null || row.assistant !== assistant));
  let length = 0;
  const first = rows.findLastIndex(({ text }) => (length += text.length) > mostToTell) + 1;
  const about = question.replyTo === null ? undefined : db().select().from(groupMessage).where(eq(groupMessage.id, question.replyTo)).get();
  return groupPrompt({ since: rows.slice(first).map(said), cut: first > 0, question: said(question), about: about && said(about) });
}

/** Whoever asked allows what the assistant wants to write, or doesn't. Then the app writes it, not the assistant. */
export async function decide(person: Person, group: string, message: number, call: string, allow: boolean) {
  groupOf(person, group);
  const run = shared.groupAnswers?.get(message);
  const question = run?.group === group ? run.questions.get(call) : undefined;
  if (!question) throw new Refused(409, "It is too late for this. Ask again.");
  if (db().select().from(groupMessage).where(eq(groupMessage.id, message)).get()?.person !== person.id) throw new Refused(403, "Only the person who asked can allow this.");
  const { answer, tool, input } = question;
  answer(allow ? await write(person, tool, input) : { saved: false });
  run!.questions.delete(call);
}

/** Everyone in the group can stop an answer. */
export function stopAnswer(person: Person, group: string, message: number) {
  groupOf(person, group);
  const run = shared.groupAnswers?.get(message);
  if (run?.group === group) run.stop.abort();
}

/** Somebody takes back what an assistant remembered in this answer. LittleDB's reviewer learns from it. */
export async function undo(person: Person, group: string, message: number) {
  groupOf(person, group);
  const row = db().select().from(groupMessage).where(and(eq(groupMessage.id, message), eq(groupMessage.group, group))).get();
  if (row?.trace) await littleDBFromEnv().logUserAction("Undid a saved memory", { traceId: row.trace, userId: `u:${person.id}` });
}

/** Stops what is being answered in a group, and waits until it is over. That is all of it, or what one assistant answers or one person asked. */
export async function stopAnswers(group: string, { assistant, person }: { assistant?: string; person?: string } = {}) {
  const runs = [...shared.groupAnswers?.values() ?? []].filter(run => run.group === group && (assistant === undefined || run.assistant === assistant) && (person === undefined || run.person === person));
  for (const { stop } of runs) stop.abort();
  await Promise.all(runs.map(({ over }) => over));
}

/** The questions that are being answered in a group now, one for each assistant. */
function askedNow(user: string) {
  const group = groupIn(user);
  const rows = group === undefined ? [] : db().select().from(groupMessage).where(and(eq(groupMessage.group, group), eq(groupMessage.state, "answering"))).orderBy(asc(groupMessage.id)).all();
  return rows.filter(({ assistant }, at) => rows.findIndex(each => each.assistant === assistant) === at);
}

/** Who asks an assistant in a group on this computer now, and what the assistant is there. See `answersHere` in `assistants.ts`. */
export function askerHere(user: string, assistant?: string) {
  const row = askedNow(user).find(each => each.assistant === assistant);
  const person = row?.person ? activePerson(row.person) : undefined;
  const found = row && db().select().from(groupChat).where(eq(groupChat.id, row.group)).get();
  return person && found && { person, group: { name: found.name, people: namesOf(peopleIn(found.id), 40) } };
}

/** The person a tool of this app works for: `user`, or whoever asks in a group. Nobody while two people ask two assistants there, because the tool doesn't say which one it is. */
export function workingFor(user: string) {
  const [asker, ...others] = new Set(askedNow(user).map(({ person }) => person ?? ""));
  return activePerson(asker !== undefined && !others.length ? asker : user);
}
