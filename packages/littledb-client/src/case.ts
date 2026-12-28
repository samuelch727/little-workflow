import { isRecord } from "./util.js";

/** One message of a test case. */
export type CaseMessage = { role: "user" | "assistant"; content: string };

/**
 * The messages of a test case (`run.item.input`): one question, or a chat that ends with one.
 * LittleDB saves a recorded chat as `{ messages: [{ role, text }] }`. Your own cases can also use
 * `content`, a plain string, `{ text }` or `{ message }`.
 */
export function caseMessages(input: unknown): CaseMessage[] {
  const list = isRecord(input) && Array.isArray(input.messages) ? input.messages : [{ role: "user", content: isRecord(input) ? (input.message ?? input.text) : input }];
  const messages = list.map((entry): CaseMessage => {
    const content = isRecord(entry) ? words(entry.text ?? entry.content) : "";
    if (!content || !isRecord(entry) || (entry.role !== "user" && entry.role !== "assistant")) {
      throw new TypeError("Expected a user or assistant message with text.");
    }
    return { role: entry.role, content };
  });
  if (messages.at(-1)?.role !== "user") throw new TypeError("This case has no message to answer. Give it a text, or { messages } that ends with the person's message.");
  return messages;
}

/** The words of a message: a text, or its text parts. */
export function words(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
}
