import type { AgentTrigger } from "@little-stack/littledb/agents/client";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { startedBy } from "./assistant.ts";

/** One thing on the screen in a conversation. `id` is unique in it. */
export type Entry = { id: string } & (
  | { kind: "away" }
  | { kind: "you"; text: string }
  /** `from` is the watch that made the assistant write. Its title is known when it was set in this conversation. */
  | { kind: "assistant"; text: string; message: UIMessage; from?: { id: string; at?: string; title?: string } }
  | { kind: "did"; what: "read" | "remembered" | "changed" | "declined"; text: string }
  | { kind: "watch"; watch: string; title: string; when: AgentTrigger["when"] }
  /** `call` is the question's name in `State.questions`. */
  | { kind: "ask"; call: string; order: string; note: string }
  | { kind: "expired"; order: string; note: string }
);

type Tool = { call: string; name: string; state: string; input: Record<string, any>; output: Record<string, any> };

/** What a tool call looks like while it runs and when it is done. A tool that is not here leaves no line. */
const words: Record<string, [doing: string, done: string]> = {
  find_orders: ["Looking through the orders", "Looked through the orders"],
  stock_levels: ["Checking the stock", "Checked the stock"],
  staff_directory: ["Looking people up", "Looked people up"],
  company_calendar: ["Reading the calendar", "Read the calendar"],
};

/** Turns the messages into what the page draws, the oldest first. `asked` are the questions this page can still answer. */
export function entriesOf(messages: UIMessage[], { away, asked }: { away?: string; asked: (toolCallId: string) => boolean }) {
  const entries: Entry[] = [];
  const titles = new Map<string, string>();
  let from: { id: string; at?: string; title?: string } | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      // Nobody wrote this one. It is the instruction a watch carries for the assistant.
      const started = startedBy(message);
      from = started && { ...started, title: titles.get(started.id) ?? titles.get(started.id.replace(/\.[^.]*$/u, "")) };
      if (!from) entries.push({ id: message.id, kind: "you", text: textOf(message) });
      continue;
    }
    if (message.id === away) entries.push({ id: "away", kind: "away" });
    message.parts.forEach((part, index) => {
      const id = `${message.id}-${index}`;
      if (part.type === "text" && part.text.trim()) {
        entries.push({ id, kind: "assistant", text: part.text, message, from });
        from = undefined;
      }
      const entry = isToolUIPart(part) && toolEntry(toolOf(part), asked(part.toolCallId));
      if (entry && entry.kind === "watch") titles.set(entry.watch, entry.title);
      const last = entries.at(-1);
      if (entry && !(entry.kind === "did" && last?.kind === "did" && last.text === entry.text)) entries.push({ id, ...entry });
    });
    from = undefined;
  }
  return entries;
}

/** What the assistant does right now, for the line under the conversation. */
export function doingNow(messages: UIMessage[]) {
  const last = messages.at(-1);
  const part = last?.role === "assistant" ? last.parts.at(-1) : undefined;
  if (part?.type === "text") return undefined;
  const running = part && isToolUIPart(part) && part.state.startsWith("input");
  return running && words[getToolName(part)]?.[0] || "Thinking";
}

export function textOf({ parts }: UIMessage) {
  return parts.map(part => part.type === "text" ? part.text : "").join("");
}

function toolOf(part: Extract<UIMessage["parts"][number], { toolCallId: string }>): Tool {
  const { state, input, output } = part as { state: string; input?: Tool["input"]; output?: Tool["output"] };
  return { call: part.toolCallId, name: getToolName(part), state, input: input ?? {}, output: output ?? {} };
}

type Drawn = Entry extends infer Each ? Each extends Entry ? Omit<Each, "id"> : never : never;

function toolEntry({ call, name, state, input, output }: Tool, open: boolean): Drawn | undefined {
  const done = state === "output-available" && !output.error;
  if (name === "add_order_note") {
    const { order, note } = input as { order: string; note: string };
    if (state === "input-streaming") return;
    if (!done) return open ? { kind: "ask", call, order, note } : { kind: "expired", order, note };
    return output.saved ? { kind: "did", what: "changed", text: `Added the note to ${order}` } : { kind: "did", what: "declined", text: "Left it as it was" };
  }
  if (!done) return;
  if (name === "set_trigger") return output.status === "armed" ? { kind: "watch", watch: input.id, title: input.description ?? input.id, when: input.when } : undefined;
  if (name === "remove_trigger") return { kind: "did", what: "changed", text: "Stopped watching" };
  const saved = remembered(input);
  if (saved) return { kind: "did", what: "remembered", text: `Remembered: ${saved}` };
  return words[name] && { kind: "did", what: "read", text: words[name][1] };
}

/** The assistant's memory is a folder of notes, each with one line that says what is in it. */
function remembered(input: Tool["input"]) {
  const written = Object.values(input).filter(value => typeof value === "string").join("\n");
  if (!written.includes("/persistent/memory/")) return;
  const line = /^description: *(.+)$/mu.exec(written)?.[1]?.trim();
  return line?.replace(/^(["'])(.*)\1$/u, "$2");
}
