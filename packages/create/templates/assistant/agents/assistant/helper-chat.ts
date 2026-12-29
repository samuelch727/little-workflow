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

/** The assistant's messages to a helper. The others there are from the person. */
export const taskMessage = (toolCallId: string) => `task-${toolCallId}`;
export const isTask = ({ id }: { id: string }) => id.startsWith("task-");

/** A task as a helper on your computer gets it. On LittleDB the instructions are part of the system text, in `agent.ts`. */
export const taskPrompt = (task: string) => `${helperInstructions}\n\n# Your part\n\n${task}`;
