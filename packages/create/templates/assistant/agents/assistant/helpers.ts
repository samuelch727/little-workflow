import { setTimeout as pause } from "node:timers/promises";
import { harnessToolContext, withEffect, withMock, type HarnessToolExecutionContext, type ToolGate } from "@little-stack/harness";
import { littleAgent, LittleAgentError, type LittleAgent } from "@little-stack/littledb/agents/client";
import { tool, type ModelMessage, type UIMessage } from "ai";
import { z } from "zod";
import { builtAppTools } from "./built-apps.ts";
import { asksFirst } from "./company.ts";
import { documentTools } from "./documents.ts";
import { functionTools } from "./functions.ts";
import { helperChat, isHelper, noAnswer, notForHelpers, resultOf, taskMessage, taskPrompt, type Result } from "./helper-chat.ts";
import { isTriggerPrompt, isWokenPrompt } from "./live.ts";
import { lookTools } from "./look.ts";
import { tryTools } from "./try.ts";

/**
 * Where this person's conversations are, and the key that lets the assistant start one for them. With `here` their page
 * asked for this answer. Then the assistant doesn't wait for its helpers, and the page brings the results.
 */
export type HelperAccess = { url: string; token: string; here?: boolean };

/**
 * The tools that have no code here. For the assistant itself the person's page does them. For a helper the app does, in
 * `lib/helper-work.ts`, so the person can go on talking or close the page.
 */
export const onThePage = ["save_page", "open_page", ...Object.keys({ ...functionTools, ...documentTools, ...lookTools, ...tryTools, ...builtAppTools }), ...asksFirst];
/**
 * What belongs to the conversation with the person: their files there, the apps of their own, and their yes. A helper has
 * the tools all the same, because without them the model would read something else from the start.
 */
export const notHelpers = ["keep_file", ...Object.keys(builtAppTools), ...asksFirst];
export const helperGate: ToolGate = ({ name }) => notHelpers.includes(name) ? { action: "stub", result: notForHelpers, reason: "helper" } : { action: "run" };
/**
 * LittleDB gives the model only the tools that come with a message. These answer while the assistant waits for its helper,
 * because nobody is there then. What a helper makes, the person has to see.
 */
const tools = Object.fromEntries(onThePage.map(name => [name, () => notForHelpers]));

/**
 * Lets the assistant share out its work. Each call starts a conversation with another copy of the assistant. Calls made
 * together run side by side. Because a helper is a conversation, the person can open it while it works, read along and
 * write to it, and it is still there afterwards.
 *
 * While the person is there, the call ends as soon as the helper has begun, so the person can go on talking. The result
 * comes later, as `helper-chat.ts` says. In a turn that a trigger or a page started, the call waits for the answer.
 *
 * When LittleDB tests a change, nothing is started. The assistant is told so and looks things up by itself, so a test
 * still shows what it would hand over, and the answer is as good as without helpers.
 */
export function helperTool(accessOf: (context: HarnessToolExecutionContext) => HelperAccess | undefined) {
  return withMock(withEffect(tool({
    description: "Give longer work, or one part of it, to a helper. A helper is another assistant with your tools and your memory, and it works on its own. "
      + "It is for a page or a document to make or change, a briefing, a comparison, a look through many records or research on the web, never for what a look or two would tell you. "
      + "To have several parts done at the same time, call this once for each part, all in the same step. "
      + "A helper sees only the task you write, not this conversation. The person can open a helper and write to it; the result says what they told it. "
      + "When the result says that it has started, the helper works on its own, and its answer comes into this conversation later.",
    inputSchema: z.object({
      name: z.string().describe("What the helper does, in two or three words, such as Stock levels or Cities in the chart. The person sees it."),
      task: z.string().describe("Everything the helper needs to know, in two to five sentences: what to find out, for which days, and what its answer should hold. Or what to make or change, in the person's own words, with the link of the page or the document."),
      helper: z.string().optional().describe("Only to go on with a helper you asked before: the `helper` from its result"),
    }),
    execute: async ({ name, task, helper }, options) => {
      const context = harnessToolContext(options);
      if (isHelper(context.session.id)) return { error: "You are a helper, and helpers have none of their own. Do this part yourself." };
      const access = accessOf(context);
      if (!access) return { error: "You have no helpers in this conversation. Do this part yourself." };
      const chat = helperChat(context.session.id, options.toolCallId, helper);
      const agent = littleAgent(access.url, { user: access.token });
      const message: UIMessage = { id: taskMessage(options.toolCallId), role: "user", parts: [{ type: "text", text: taskPrompt(task) }] };
      try {
        // It would begin with this only after what it does now, and the assistant would wait for that.
        if (helper && access.here && await isAnswering(agent, chat, options.abortSignal)) return { error: "This helper still works, and its answer comes by itself. Give this to another one: leave out `helper`." };
        const answer = await send(agent, chat, message, options.abortSignal);
        if (!access.here || isAlone(options.messages)) return { helper: chat, ...await finish(agent, chat, name, message.id, answer, options.abortSignal) };
        // It goes on without a reader.
        await answer.cancel();
        void agent.updateChat(chat, { title: name }).catch(() => {});
        return { helper: chat, started: true };
      } catch (error) {
        // Whoever stopped the assistant doesn't want its helpers to go on.
        if (options.abortSignal?.aborted) await agent.stopChat(chat, message.id).catch(() => {});
        options.abortSignal?.throwIfAborted();
        return { helper: chat, error: error instanceof Error ? error.message : String(error) };
      }
    },
  }), "write"), () => ({ error: "This is a test, and there are no helpers in it. Do this part yourself now." }));
}

/** A trigger or a page started this turn, so nobody may be there to bring a result later. */
function isAlone(messages: ModelMessage[]) {
  const asked = messages.findLast(({ role }) => role === "user")?.content ?? "";
  const text = typeof asked === "string" ? asked : asked.map(part => part.type === "text" ? part.text : "").join("");
  return isTriggerPrompt(text) || isWokenPrompt(text);
}

async function finish(agent: LittleAgent, chat: string, name: string, task: string, answer: ReadableStream<{ type: string }>, signal?: AbortSignal) {
  const finished = await read(answer);
  void agent.updateChat(chat, { title: name }).catch(() => {});
  return resultFrom(agent, chat, task, { finished, signal });
}

/** Waits for what comes of a task. The person can stop the helper and tell it something else, so this looks again some times before it gives up. */
export async function resultFrom(agent: LittleAgent, chat: string, task: string, { finished = false, signal }: { finished?: boolean; signal?: AbortSignal } = {}): Promise<Result> {
  for (let looks = 1; ; looks++) {
    await pause(finished ? 300 : 1500, undefined, { signal });
    if (await readAlong(agent, chat, signal)) {
      looks = 0;
      continue;
    }
    const result = resultOf(await agent.history(chat), task);
    // Words without an end are perhaps an answer that the person's own words are about to take the place of.
    if (result.answer && (finished || result.personSaid || looks > 1)) return result;
    if (finished || looks === 6) return { error: noAnswer, ...result };
  }
}

/** LittleDB limits how many turns a person starts in a minute. A larger group of helpers waits for its place. */
async function send(agent: LittleAgent, chatId: string, message: UIMessage, abortSignal?: AbortSignal) {
  for (;;) {
    try {
      return await agent.transport({ tools }).sendMessages({ trigger: "submit-message", chatId, messageId: undefined, messages: [message], abortSignal });
    } catch (error) {
      const seconds = error instanceof LittleAgentError && error.status === 429 ? error.retryAfterSeconds : undefined;
      if (seconds === undefined || seconds > 60) throw error;
      await pause(seconds * 1000, undefined, { signal: abortSignal });
    }
  }
}

/** Waits for the end of an answer. False when something stopped it. */
export async function read(answer: ReadableStream<{ type: string }>) {
  let last = "";
  try {
    for await (const { type } of answer) last = type;
  } catch {
    return false;
  }
  return last === "finish";
}

/** Reads what is being written in a conversation to its end. False when nothing is. LittleDB lets only a few look at one answer, so nobody asks for it again and again. */
export async function readAlong(agent: LittleAgent, chatId: string, abortSignal?: AbortSignal) {
  const answer = await agent.transport().reconnectToStream({ chatId, abortSignal });
  if (answer) await read(answer);
  return answer !== null;
}

async function isAnswering(agent: LittleAgent, chatId: string, abortSignal?: AbortSignal) {
  const answer = await agent.transport().reconnectToStream({ chatId, abortSignal });
  await answer?.cancel();
  return answer !== null;
}
