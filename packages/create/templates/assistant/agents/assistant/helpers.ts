import { setTimeout as pause } from "node:timers/promises";
import { harnessToolContext, withEffect, type HarnessToolExecutionContext } from "@little-stack/harness";
import { littleAgent, LittleAgentError, type LittleAgent } from "@little-stack/littledb/agents/client";
import { tool, type UIMessage } from "ai";
import { z } from "zod";
import { helperChat, isHelper, isTask, taskMessage } from "./helper-chat.ts";

/** Where this person's conversations are, and the key that lets the assistant start one for them. */
export type HelperAccess = { url: string; token: string };

/**
 * Lets the assistant share out its work. Each call starts a conversation with another copy of the assistant and waits
 * for the answer. Calls made together run side by side. Because a helper is a conversation, the person can open it
 * while it works, read along and write to it, and it is still there afterwards.
 */
export function helperTool(accessOf: (context: HarnessToolExecutionContext) => HelperAccess | undefined) {
  return withEffect(tool({
    description: "Give one part of a larger job to a helper. A helper is another assistant with your tools and your memory, and it works on its own. "
      + "To have several parts done at the same time, call this once for each part, all in the same step. "
      + "A helper sees only the task you write, not this conversation. The person can open a helper and write to it; the result says what they told it.",
    inputSchema: z.object({
      name: z.string().describe("What the helper looks into, in two or three words, such as Stock levels. The person sees it."),
      task: z.string().describe("Everything the helper needs to know: what to find out, for which days, and what its answer should hold"),
      helper: z.string().optional().describe("Only to go on with a helper you asked before: the `helper` from its result"),
    }),
    execute: async ({ name, task, helper }, options) => {
      const context = harnessToolContext(options);
      if (isHelper(context.session.id)) return { error: "You are a helper, and helpers have none of their own. Do this part yourself." };
      const access = accessOf(context);
      if (!access) return { error: "You have no helpers in this conversation. Do this part yourself." };
      const chat = helperChat(context.session.id, options.toolCallId, helper);
      const agent = littleAgent(access.url, { user: access.token });
      const message: UIMessage = { id: taskMessage(options.toolCallId), role: "user", parts: [{ type: "text", text: task }] };
      try {
        return { helper: chat, ...await ask(agent, chat, name, message, options.abortSignal) };
      } catch (error) {
        // Whoever stopped the assistant doesn't want its helpers to go on.
        if (options.abortSignal?.aborted) await agent.stopChat(chat, message.id).catch(() => {});
        options.abortSignal?.throwIfAborted();
        return { helper: chat, error: error instanceof Error ? error.message : String(error) };
      }
    },
  }), "write");
}

async function ask(agent: LittleAgent, chat: string, name: string, message: UIMessage, signal?: AbortSignal) {
  const finished = await read(await send(agent, chat, message, signal));
  void agent.updateChat(chat, { title: name }).catch(() => {});
  // The person can stop the helper and tell it something else. Then its answer to them is the one that counts.
  for (let looks = 1; ; looks++) {
    await pause(finished ? 300 : 1500, undefined, { signal });
    if (await isAnswering(agent, chat, signal)) {
      looks = 0;
      continue;
    }
    const messages = await agent.history(chat);
    const since = messages.slice(messages.findLastIndex(({ id }) => id === message.id) + 1);
    const personSaid = since.filter(isPersons).map(textOf);
    const answer = since.slice(since.findLastIndex(isPersons) + 1).findLast(({ role }) => role === "assistant")?.parts.findLast(part => part.type === "text")?.text;
    if (answer && (finished || personSaid.length)) return { ...personSaid.length && { personSaid }, answer };
    if (finished) return { error: "The helper gave no answer." };
    if (looks === 6) return { ...personSaid.length && { personSaid }, error: "The person stopped this helper before it had an answer." };
  }
}

const isPersons = (message: UIMessage) => message.role === "user" && !isTask(message);

/** LittleDB limits how many turns a person starts in a minute. A larger group of helpers waits for its place. */
async function send(agent: LittleAgent, chatId: string, message: UIMessage, abortSignal?: AbortSignal) {
  for (;;) {
    try {
      return await agent.transport().sendMessages({ trigger: "submit-message", chatId, messageId: undefined, messages: [message], abortSignal });
    } catch (error) {
      const seconds = error instanceof LittleAgentError && error.status === 429 ? error.retryAfterSeconds : undefined;
      if (seconds === undefined || seconds > 60) throw error;
      await pause(seconds * 1000, undefined, { signal: abortSignal });
    }
  }
}

/** Waits for the end of an answer. False when something stopped it. */
async function read(answer: ReadableStream<{ type: string }>) {
  let last = "";
  try {
    for await (const { type } of answer) last = type;
  } catch {
    return false;
  }
  return last === "finish";
}

async function isAnswering(agent: LittleAgent, chatId: string, abortSignal?: AbortSignal) {
  const answer = await agent.transport().reconnectToStream({ chatId, abortSignal });
  // Whoever goes on reading keeps the answer alive, and then the person could not stop it.
  await answer?.cancel();
  return answer !== null;
}

const textOf = ({ parts }: UIMessage) => parts.map(part => part.type === "text" ? part.text : "").join("");
