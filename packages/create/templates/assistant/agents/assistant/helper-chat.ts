import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { helperInstructions } from "./instructions.ts";
import { assistantIn, startOf } from "./shared.ts";

/**
 * A helper is a conversation of its own, with the assistant that asked it in the conversation `from`. It is called after
 * the tool call that started it, so the page knows its name as soon as it sees the call. `again` is a helper the assistant goes on with.
 */
export const helperChat = (from: string, toolCallId: string, again?: string) =>
  again && isHelper(again) && assistantIn(again) === assistantIn(from) ? again : `${startOf(assistantIn(from))}helper-${toolCallId.replace(/[^\w-]/gu, "").slice(-60)}`;

/** On your computer the person's name stands in front, as in `ada.helper-…`. */
export const isHelper = (session: string) => /^(?:[\w-]+\.)?(?:with-[a-z\d]+-)?helper-/u.test(session);

/** What a helper hears when it wants something that only the assistant can do, or something to keep while the person is away. */
export const notForHelpers = { error: "Helpers can't do this. Write in your answer what the assistant needs for it, and it does it." };

/** The assistant's messages to a helper. The others there are from the person. */
export const taskMessage = (toolCallId: string) => `task-${toolCallId}`;
export const isTask = ({ id }: { id: string }) => id.startsWith("task-");

const above = "\n\n# Your part\n\n";
/**
 * A task as the helper gets it. What a helper is stands here and not in the system text. So a helper begins with the same
 * text and the same tools as the assistant that asked it, and the model provider still has those in its cache. They are
 * the larger part of what a helper costs.
 */
export const taskPrompt = (task: string) => `${helperInstructions}${above}${task}`;
/** The task alone, as the person reads it. */
export const taskIn = (prompt: string) => prompt.slice(prompt.indexOf(above) < 0 ? 0 : prompt.indexOf(above) + above.length);

const isPersons = (message: UIMessage) => message.role === "user" && !isTask(message);
const textOf = ({ parts }: UIMessage) => parts.map(part => part.type === "text" ? part.text : "").join("");

/** What came of a task. Without an `answer` the helper has none yet, or never gives one: then `error` says why. */
export type Result = {
  answer?: string;
  /** What the person told the helper meanwhile. */
  personSaid?: string[];
  error?: string;
  /** What it made or changed, as it was at the end. */
  pages?: { pageId: string; title: string; version: number }[];
  documents?: { document: string; name: string; did: "made" | "changed" }[];
};
export const noAnswer = "The helper gave no answer.";
const stoppedOne = "The person stopped this helper before it had an answer.";
/** LittleDB says so on the message whose answer the person stopped, and gave up. */
const isStopped = ({ metadata }: UIMessage) => (metadata as { littledb?: { stopped?: boolean } } | undefined)?.littledb?.stopped === true;

/** Reads what came of a task in the helper's conversation. The person can have told it something else. Then its answer to them is the one that counts. */
export function resultOf(messages: UIMessage[], task: string): Result {
  const at = messages.findLastIndex(({ id }) => id === task);
  if (at < 0) return {};
  const next = messages.findIndex((message, index) => index > at && isTask(message));
  const since = messages.slice(at, next < 0 ? undefined : next);
  const personSaid = since.filter(isPersons).map(textOf);
  const asked = since.findLastIndex(({ role }) => role === "user");
  // Words that broke off, or with something after them, are not its answer. It failed then, or it still works.
  const last = since.slice(asked + 1).findLast(({ role }) => role === "assistant")?.parts.findLast(part => part.type === "text" || isToolUIPart(part));
  const answer = last?.type === "text" && last.state !== "streaming" && last.text;
  return { ...madeIn(since), ...personSaid.length && { personSaid }, ...isStopped(since[asked]!) ? { error: stoppedOne } : answer && { answer } };
}

/** The pages that a helper saved, and the documents that it wrote in. */
function madeIn(messages: UIMessage[]): Pick<Result, "pages" | "documents"> {
  const pages = new Map<string, NonNullable<Result["pages"]>[number]>(), documents = new Map<string, NonNullable<Result["documents"]>[number]>();
  for (const part of messages.flatMap(({ parts }) => parts.filter(isToolUIPart))) {
    if (part.state !== "output-available") continue;
    const tool = getToolName(part), { pageId, title, version, document, name } = (part.output ?? {}) as Record<string, never>;
    if (tool === "save_page" && pageId) pages.set(pageId, { pageId, title, version });
    if ((tool === "make_document" || tool === "change_document" || tool === "ask_database") && document) documents.set(document, { document, name, did: tool !== "change_document" ? "made" : documents.get(document)?.did ?? "changed" });
  }
  return { ...pages.size && { pages: [...pages.values()] }, ...documents.size && { documents: [...documents.values()] } };
}

// While a person is there, the assistant doesn't wait for its helpers. They go on by themselves, and the person goes on
// talking. When all helpers that it asked in one answer are done, their results come into the conversation as a message
// that nobody wrote. The person's page sends it, or the app when no page is open, in `lib/reports.ts`.

/** Helpers that the assistant asked in one answer. `id` is that of the message that brings their results. */
export type Job = { id: string; helpers: { chat: string; /** The message with the task. */ task: string; name: string; /** The task in words. */ about: string }[] };

export const isReport = ({ id }: { id: string }) => id.startsWith("helpers-");

const startedIn = ({ parts }: UIMessage) => parts.filter(isToolUIPart).filter(part => getToolName(part) === "ask_helper" && hasStarted((part as { output?: unknown }).output));
/** The id of the job that the assistant gave out in this message. */
export function jobIn(message: UIMessage) {
  const [first] = startedIn(message);
  return first && `helpers-${first.toolCallId}`;
}

/** The jobs in a conversation whose results are not in it yet. */
export function jobsIn(chat: string, messages: UIMessage[]): Job[] {
  return messages.flatMap(message => {
    const id = jobIn(message);
    if (!id || messages.some(message => message.id === id)) return [];
    return [{ id, helpers: startedIn(message).map(({ toolCallId, input }) => {
      const { name, task: about, helper } = input as { name: string; task: string; helper?: string };
      return { chat: helperChat(chat, toolCallId, helper), task: taskMessage(toolCallId), name, about };
    }) }];
  });
}
/** The helper works on its own, and the assistant didn't wait for it. */
export const hasStarted = (output: unknown) => (output as { started?: boolean } | null | undefined)?.started === true;

type Reported = Result & { name: string; helper: string };
const nobody = "Nobody wrote this. Your helpers are done:\n\n";
/** What the assistant reads when its helpers are done. Nothing when the person stopped all of them, because then they want nothing of it. */
export function reportPrompt({ helpers }: Job, results: Result[]) {
  if (results.every(({ error }) => error === stoppedOne)) return;
  // Otherwise one that always fails could be asked again and again while nobody looks.
  const told = ({ error, ...result }: Result) => ({ ...result, ...error && { error: error === noAnswer ? `${error} Tell the person, and ask another one for it only when they say so.` : error } });
  return `${nobody}${JSON.stringify(helpers.map(({ chat, name }, index): Reported => ({ name, helper: chat, ...told(results[index]!) })), null, 2)}`;
}
/** The results in such a message, by the helper's conversation. */
export function reportIn(message: UIMessage): Map<string, Reported> {
  const text = textOf(message);
  const results = isReport(message) && text.startsWith(nobody) ? JSON.parse(text.slice(nobody.length)) as Reported[] : [];
  return new Map(results.map(each => [each.helper, each]));
}
