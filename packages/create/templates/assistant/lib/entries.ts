import type { AgentTrigger } from "@little-stack/littledb/agents/client";
import { getToolName, isToolUIPart, type FileUIPart, type UIMessage } from "ai";
import { hasStarted, helperChat, isReport, isTask, jobIn, reportIn, taskIn, taskMessage } from "../agents/assistant/helper-chat.ts";
import { didWords, isDid, titleFrom, watchTool } from "../agents/assistant/app-words.ts";
import { isWoken, wokenBy } from "../agents/assistant/live.ts";
import { assistantIn } from "../agents/assistant/shared.ts";
import { asksToConnect, isDoing, startedBy, type Asking, type Held } from "./assistant.ts";
import { asks, tools } from "./company.ts";
import type { DatabaseChange, WhatChanges } from "./databases.ts";
import { documentKind, titleOf, type DocumentKind } from "./document-kinds.ts";
import { documentIn, documentsIn, type Named } from "./document-links.ts";
import { filesOf } from "./files.ts";
import type { Note } from "./notes.ts";
import { wordsIn } from "./pointed.ts";
import { titled } from "./tags.ts";
import { workflowTitle } from "./workflows.ts";

/** One thing on the screen in a conversation. `id` is unique in it. */
export type Entry = { id: string } & (
  | { kind: "away" }
  /** What others taught a shared assistant while the person was not here. */
  | { kind: "news"; notes: Note[] }
  /** `waits` until the assistant is through with what it does now. */
  | { kind: "you"; text: string; files?: FileUIPart[]; documents?: Named[]; waits?: boolean }
  /** What the person did on the page, such as signing in, where the assistant went on from that. */
  | { kind: "step"; text: string }
  /** `from` is the watch, or the page, that made the assistant write. The title of a watch is known when it was set in this conversation. */
  | { kind: "assistant"; text: string; writing: boolean; message: UIMessage; from?: From }
  /** An interface the assistant drew, in the place where it began to. `ui` is its name in this message. */
  | { kind: "view"; ui: string; title: string; part: UIMessage["parts"][number]; message: UIMessage; writing: boolean }
  /** An interface that was kept as a page, or a page that the assistant opened. */
  | { kind: "page"; page: string; title: string; version: number }
  /** A document that the assistant made or changed. While it is still `writing` a new one, `State.drafts` has its id under `call`. */
  | { kind: "document"; call: string; document?: string; name: string; is?: DocumentKind; did: "made" | "changed" | "kept"; writing?: boolean }
  /**
   * One part of the work, in a conversation of its own. `task` is the assistant's message there. `answer` is missing until it
   * has one. The person can go on talking when the assistant didn't wait for it: then it works `beside` the conversation.
   */
  | { kind: "helper"; chat: string; task: string; name: string; answer?: string; now?: boolean; beside?: boolean }
  /** What the assistant asked a helper to do. It stands in the helper's conversation. */
  | { kind: "task"; text: string; files?: FileUIPart[] }
  /** What it thought while it did the things beside it. `now` while it thinks: what it thinks at this moment, empty until the first word. */
  | { kind: "thought"; text: string; now?: string }
  /** The to-do list of a longer job, as the assistant wrote it last. Nothing in it is `now` once the assistant stops. */
  | { kind: "todos"; todos: Todo[] }
  /** `now` while it still does this. `workflow` is the name of the one that ran. */
  | { kind: "did"; what: "read" | "remembered" | "changed" | "ran" | "failed"; text: string; now?: boolean; workflow?: string; /** The app that it used, as the assistant calls it. */ app?: string }
  /** What the assistant saved for everyone who shares it. `reply` is the message that did. */
  | { kind: "taught"; text: string; reply: string }
  /** A function that it wrote for a page. */
  | { kind: "function"; title: string; code: string }
  /** A job that the assistant can run again, in every conversation of this person. */
  | { kind: "workflow"; name: string; title: string; text: string }
  /** The assistant noticed a job that comes back, and offers to make a workflow of it. It stands under the answer. */
  | { kind: "offer"; call: string; job: string; noticed: string; better: string }
  /** `once` is a reminder that comes a single time. */
  | { kind: "watch"; watch: string; title: string; when: AgentTrigger["when"]; once: boolean }
  /** An app that the assistant can use once the person is signed in to it. */
  | { kind: "connect"; app: string; title: string }
  /** An address that something outside sends to. `input` is its id. */
  | { kind: "input"; input: string; title: string }
  /** An app that somebody here built. `app` is its id. The person builds it in this conversation. */
  | { kind: "app"; app: string; title: string }
  /** What the person does next for it: signs in, fills in how people sign in, or chooses who has it. */
  | { kind: "app-sign-in" | "app-form" | "app-share"; app: string; title: string }
  /** What the assistant changes in a database. It asks like this too. `did` is there once it is done, and `State.questions` has what it would do until then. */
  | { kind: "change"; call: string; change: DatabaseChange; did?: WhatChanges; answer: Answer }
  /**
   * The assistant asks before it writes. `call` is the question's name in `State.questions`, for as long as `answer` is
   * `waiting`. A call in an app has `rows`, with everything that it sends.
   */
  | { kind: "ask"; call: string; tool: string; input: Record<string, unknown>; title: string; text: string; rows?: [name: string, value: string][]; answer: Answer }
);
/** What the person said to a question of the assistant. */
export type Answer = "waiting" | "saving" | "allowed" | "declined" | "none";

export type Todo = { text: string; state: "done" | "now" | "open" };
type From = { id: string; at?: string; title?: string; page?: boolean };
type Tool = { call: string; name: string; title?: string; state: string; input: Record<string, any>; output: Record<string, any> };

/** What a tool call looks like while it runs and when it is done. A tool that is not here leaves no line. */
const words: Record<string, [doing: string, done: string]> = {
  ...Object.fromEntries(Object.entries(tools).map(([name, { doing, done }]) => [name, [doing, done]])),
  search_web: ["Searching the web", "Searched the web"],
  read_web_page: ["Reading a web page", "Read a web page"],
  read_files: ["Reading files", "Read files"],
  save_page: ["Saving the page", "Saved the page"],
  open_page: ["Looking through your pages", "Looked through your pages"],
  write_function: ["Writing a function", "Wrote a function"],
  read_function: ["Reading the function", "Read the function"],
  make_input: ["Preparing an address", ""],
  read_input: ["Looking at what came in", "Looked at what came in"],
  find_databases: ["Looking through your databases", "Looked through your databases"],
  ask_database: ["Asking the database", "Asked the database"],
  change_database: ["Preparing a change", ""],
  find_documents: ["Looking through your documents", "Looked through your documents"],
  read_document: ["Reading a document", "Read"],
  find_app_calls: ["Looking in your apps", ""],
  change_document: ["Changing a document", ""],
  keep_file: ["Opening the file", ""],
  look: ["Looking at it", "Looked at it"],
  try_page: ["Trying it out", "Tried it out"],
  run_ad_hoc_plan: ["Working through a plan", "Worked through a plan"],
};

type Known = {
  /** The conversation. */
  chat?: string;
  away?: string;
  /** It stands under the message `after`, or on top. */
  news?: { notes: Note[]; after?: string };
  /** The questions this page can still answer. One about an app says what it asks. */
  asked: (toolCallId: string) => Asking | boolean;
  /** The assistant is answering, so what is unfinished in the last message goes on now. */
  working?: boolean;
  /** What the person wrote meanwhile. */
  held?: Held;
  /** True for a helper that gives no answer any more. */
  ended?: (helper: string) => boolean;
};

/** Turns the messages into what the page draws, the oldest first. */
export function entriesOf(messages: UIMessage[], { chat = "", away, news, asked, working = false, held, ended = () => false }: Known) {
  const entries: Entry[] = [];
  const tell = (after?: string) => { if (news && news.after === after) entries.push({ id: "news", kind: "news", notes: news.notes }); };
  tell();
  const titles = new Map<string, string>();
  const reports = new Map(messages.filter(isReport).map(message => [message.id, reportIn(message)]));
  let from: From | undefined, request = "";
  // Its name comes from its place in the turn, so it stays the same line from before the first word until it is over.
  let turn = "", thoughts = 0;
  const think = () => {
    const last = entries.findLast(({ kind }) => kind !== "did");
    if (last?.kind === "thought" && last.id.startsWith(`${turn}-thought-`)) return last;
    const thought: Extract<Entry, { kind: "thought" }> = { id: `${turn}-thought-${thoughts++}`, kind: "thought", text: "" };
    entries.push(thought);
    return thought;
  };
  for (const message of messages) {
    if (message.role === "user") {
      turn = message.id;
      thoughts = 0;
      // What its helpers found stands in their lines already. What they made has a card.
      if (isReport(message)) {
        const results = [...reports.get(message.id)!.values()], cards = new Map<string, Entry>();
        // Two helpers can have changed the same one. The last version is the one to open.
        for (const { pageId: page, title, version } of results.flatMap(({ pages = [] }) => pages).sort((a, b) => a.version - b.version)) cards.set(page, { id: `${message.id}-${page}`, kind: "page", page, title, version });
        for (const { document, name, did } of results.flatMap(({ documents = [] }) => documents)) cards.set(document, { id: `${message.id}-${document}`, kind: "document", call: message.id, document, name: titleOf(name), is: documentKind(name), did });
        entries.push(...cards.values());
        continue;
      }
      // Nobody wrote this one. It is the instruction a watch carries for the assistant, or what a page found.
      const started = startedBy(message), woken = isWoken(message) && wokenBy(textOf(message));
      from = started ? { ...started, title: titles.get(started.id) ?? titles.get(started.id.replace(/\.[^.]*$/u, "")) }
        : woken ? { ...woken, id: woken.page, page: true } : undefined;
      const files = filesOf(message), { documents, words } = documentsIn(textOf(message));
      if (!isDid(message)) request = wordsIn(words);
      if (isDid(message)) entries.push({ id: message.id, kind: "step", text: didWords(textOf(message)) });
      else if (!from) entries.push(isTask(message) ? { id: message.id, kind: "task", text: taskIn(words), ...files.length && { files } } : { id: message.id, kind: "you", text: words, ...files.length && { files }, ...documents.length && { documents } });
      tell(message.id);
      continue;
    }
    if (message.id === away) entries.push({ id: "away", kind: "away" });
    const now = working && message === messages.at(-1);
    const kept = keptIn(message);
    let offer: Entry | undefined;
    const job = jobIn(message);
    message.parts.forEach((part, index) => {
      const id = `${message.id}-${index}`;
      const ui = drawnIn(part);
      if (ui && !kept.has(ui)) {
        const call = message.parts.slice(0, index).findLast(isToolUIPart);
        entries.push({ id, kind: "view", ui, title: call && toolOf(call).input.title || request, part, message, writing: now && isWriting(message, ui) });
      }
      if (part.type === "text" && part.text.trim()) {
        entries.push({ id, kind: "assistant", text: part.text, writing: part.state === "streaming" && now, message, from });
        from = undefined;
      }
      if (part.type === "reasoning" && part.text.trim()) {
        const thought = think();
        thought.text = [thought.text, part.text.trim()].filter(Boolean).join("\n\n");
      }
      if (!isToolUIPart(part)) return;
      const tool = toolOf(part);
      const page = [...kept.values()].find(({ call }) => call === tool.call);
      if (page) return void entries.push({ id, kind: "page", ...page.shown });
      if (tool.name === "write_todos") {
        // One list for each turn. It stays where it began, and changes there.
        const list = `${turn}-todos`, at = entries.findIndex(({ id }) => id === list);
        const todos = todosIn(tool, now);
        if (at < 0 && todos.length) entries.push({ id: list, kind: "todos", todos });
        // A new version counts once all of it is there, or the list would shrink and grow again.
        else if (at >= 0 && tool.state !== "input-streaming") entries[at] = { id: list, kind: "todos", todos };
        return;
      }
      const entry = toolEntry(tool, message.id, chat, asked(part.toolCallId), now);
      if (!entry) return;
      if (entry.kind === "offer") return void (offer = { id, ...entry });
      if (entry.kind === "helper" && hasStarted(tool.output)) {
        const result = reports.get(job!)?.get(entry.chat);
        Object.assign(entry, { beside: true, answer: result?.answer, now: !result && !ended(entry.chat) });
      }
      if (entry.kind === "watch") titles.set(entry.watch, entry.title);
      // The same thing twice in a row is one line. A workflow that the assistant changes after its first run keeps its one card, and so does a document.
      const before = entries.findLastIndex((each, at) => entry.kind === "workflow"
        ? each.kind === "workflow" && each.title === entry.title && each.id.startsWith(message.id)
        : entry.kind === "document" ? !entry.writing && each.kind === "document" && each.document === entry.document && each.id.startsWith(message.id)
        : entry.kind === "app" ? each.kind === "app" && each.app === entry.app && at > entries.findLastIndex(({ kind }) => kind === "you")
        : entry.kind === "input" ? each.kind === "input" && each.input === entry.input && at > entries.findLastIndex(({ kind }) => kind === "you")
        : entry.kind === "function" ? each.kind === "function" && each.title === entry.title && each.id.startsWith(message.id)
        : entry.kind === "did" && each.kind === "did" && at === entries.length - 1 && (each.text === entry.text || words[tool.name]?.includes(each.text)));
      if (entry.kind === "document" && before >= 0) entry.did = (entries[before] as typeof entry).did;
      if (before >= 0) entries[before] = { ...entry, id: entries[before]!.id };
      else entries.push({ id, ...entry });
    });
    if (offer) entries.push(offer);
    from = undefined;
    tell(message.id);
  }
  if (working && isThinking(entries, messages)) think().now = thinkingIn(messages.at(-1));
  if (held && isDid(held)) entries.push({ id: held.id, kind: "step", text: didWords(held.text) });
  else if (held) {
    const { documents, words } = documentsIn(held.text);
    entries.push({ id: held.id, kind: "you", text: words, ...held.files.length && { files: held.files }, ...documents.length && { documents }, waits: isDoing(messages) });
  }
  return entries;
}

/** The first list comes in word by word, so its last todo can lack something. */
function todosIn({ input }: Tool, now: boolean): Todo[] {
  const states = { completed: "done", in_progress: now ? "now" : "open" } as const;
  const todos: { text?: string; status?: string }[] = Array.isArray(input.todos) ? input.todos : [];
  return todos.flatMap(({ text, status }) => text ? { text, state: states[status as keyof typeof states] ?? "open" } : []);
}

/** The name of the interface that begins with this part. little-ui adds such parts to the assistant's messages. */
function drawnIn(part: UIMessage["parts"][number]) {
  if (part.type !== "data-little-ui") return;
  const { type, uiId } = part.data as { type: string; uiId: string };
  return type === "ui-start" ? uiId : undefined;
}

/** The assistant writes this interface now, or changes it. The person sees it grow. */
function isWriting({ parts }: UIMessage, ui: string) {
  const last = parts.findLast(isToolUIPart);
  if (!last || last.state !== "input-streaming") return false;
  const { name, input } = toolOf(last);
  // The one it writes from the start is the one that came last.
  return name === "edit_ui" ? input.uiId === ui : name === "show_ui" && parts.map(drawnIn).findLast(Boolean) === ui;
}

/**
 * The interfaces of a message that are pages, with the call that saved or opened each one last. A page has its own
 * place beside the conversation, so the message shows only a card for it.
 */
function keptIn({ parts }: UIMessage) {
  const kept = new Map<string, { call: string; shown: { page: string; title: string; version: number } }>();
  for (const { call, name, input, output } of parts.filter(isToolUIPart).map(toolOf)) {
    const ui = name === "save_page" ? input.uiId : output.uiId;
    const { pageId: page, title, version } = output;
    if (page && ui) kept.set(ui, { call, shown: { page, title, version } });
    // It was changed after that, and the page was not.
    else if (name === "edit_ui") kept.delete(input.uiId);
  }
  return kept;
}

/** What it thought since the last thing it said or did. */
function thinkingIn(message?: UIMessage) {
  if (message?.role !== "assistant") return "";
  const { parts } = message;
  const since = parts.findLastIndex(({ type }) => type !== "reasoning" && type !== "step-start") + 1;
  return parts.slice(since).flatMap(part => part.type === "reasoning" ? part.text.trim() || [] : []).join("\n\n");
}

/** True while the assistant works and nothing else on the page shows it: no word of its answer comes in, no line says what it does. */
function isThinking(entries: Entry[], messages: UIMessage[]) {
  const last = entries.at(-1);
  if ((last?.kind === "view" || last?.kind === "document") && last.writing) return false;
  if (entries.some(entry => entry.kind === "helper" && entry.now && !entry.beside)) return false;
  if (last?.kind === "did" && last.now || (last?.kind === "ask" || last?.kind === "change") && last.answer !== "allowed" && last.answer !== "declined") return false;
  return messages.at(-1)?.role !== "assistant" || messages.at(-1)!.parts.at(-1)?.type !== "text";
}

/** What the assistant called this helper when it asked it something. */
export function helperName(messages: UIMessage[], chat: string): string | undefined {
  const calls = messages.flatMap(({ parts }) => parts.filter(isToolUIPart).map(toolOf)).filter(({ name }) => name === "ask_helper");
  return calls.findLast(({ call, input }) => helperChat(chat, call, input.helper) === chat)?.input.name;
}

export function textOf({ parts }: UIMessage) {
  return parts.map(part => part.type === "text" ? part.text : "").join("");
}

function toolOf(part: Extract<UIMessage["parts"][number], { toolCallId: string }>): Tool {
  const { state, title, input, output } = part as { state: string; title?: string; input?: Tool["input"]; output?: Tool["output"] };
  return { call: part.toolCallId, name: getToolName(part), title, state, input: input ?? {}, output: output ?? {} };
}

type Drawn = Entry extends infer Each ? Each extends Entry ? Omit<Each, "id"> : never : never;

function toolEntry({ call, name, title, state, input, output }: Tool, reply: string, chat: string, open: Asking | boolean, now: boolean): Drawn | undefined {
  const done = state === "output-available" && !output.error && !output.exitCode;
  if (name === "call_app" || name === watchTool) return callEntry({ call, name, state, input, output: name === watchTool ? answerIn(output) : output }, open, now);
  if (name === "build_app") return buildEntry({ call, name, state, input, output }, open, now);
  // What it finds there is for itself.
  if (name === "find_app_calls" && done) return;
  if (asks[name]) {
    if (state === "input-streaming") return;
    const unfinished = open ? "waiting" : now && state === "input-available" ? "saving" : "none";
    return { kind: "ask", call, tool: name, input, ...asks[name](input), answer: !done ? unfinished : output.saved ? "allowed" : "declined" };
  }
  // First it is tried. Only what works is asked.
  if (name === "change_database" && (open || done || state === "input-available" && !now)) {
    return { kind: "change", call, change: input as DatabaseChange, ...output.saved && { did: output as WhatChanges }, answer: done ? output.saved ? "allowed" : "declined" : open ? "waiting" : "none" };
  }
  if (done && asksToConnect(output)) return output.ref ? { kind: "connect", app: output.ref, title: output.title } : undefined;
  if (name === "ask_helper") {
    const { name: called, helper } = input as { name?: string; helper?: string };
    // A call without a conversation is one that a helper made, and it got none.
    if (state === "input-streaming" || !called || state === "output-available" && !output.helper) return;
    return { kind: "helper", chat: helperChat(chat, call, helper), task: taskMessage(call), name: called, ...done && { answer: output.answer }, ...now && !state.startsWith("output") && { now } };
  }
  if (name === "offer_workflow") return done ? { kind: "offer", call, job: input.job, noticed: input.noticed, better: input.better } : undefined;
  if (name === "make_document" && !done) return now && input.name && state.startsWith("input") ? { kind: "document", call, name: input.name, is: madeFrom.find(([key]) => key in input)?.[1], did: "made", writing: true } : undefined;
  if (name === "ask_database" && done && output.document) return { kind: "document", call, document: output.document, name: titleOf(output.name), is: "sheet", did: "made" };
  if (documentCalls[name] && done) return { kind: "document", call, document: output.document, name: titleOf(output.name), is: documentKind(output.name), did: documentCalls[name] };
  if (name === "read_files" && Array.isArray(input.paths) && input.paths.length && state !== "input-streaming" && (done || now)) {
    const files = input.paths.length === 1 ? String(input.paths[0]).split("/").findLast(Boolean) : `${input.paths.length} files`;
    return { kind: "did", what: "read", text: `${done ? "Read" : "Reading"} ${files}`, ...!done && { now } };
  }
  if (name === "read_document" && done) return { kind: "did", what: "read", text: `Read ${titleOf(output.name)}` };
  if (name === "write_function" && done) return { kind: "function", title: input.title, code: input.code };
  if (name === "make_input" && done) return { kind: "input", input: output.id, title: output.name };
  if (name === "define_workflow") {
    if (!done) return now ? { kind: "did", what: "ran", text: "Making a workflow", now } : undefined;
    return output.status === "defined" ? { kind: "workflow", name: output.tool, title: workflowTitle(input.id), text: input.description } : undefined;
  }
  // A workflow that the assistant made is a tool with a name of its own. Its title is the workflow's id.
  if (title && title.replaceAll(".", "_") === name && !words[name] || output.runId?.startsWith(`run_${name}`)) {
    const job = workflowTitle(title ?? name);
    if (!done) return now ? { kind: "did", what: "ran", text: `Running ${job}`, now, workflow: name } : undefined;
    return output.status === "completed" ? { kind: "did", what: "ran", text: `Ran ${job}`, workflow: name } : undefined;
  }
  // The assistant finds an app's call without a word here. The person sees which app it then used.
  if (name === "mcp_call_tool") {
    if (state === "input-streaming" || typeof input.server !== "string" || !done && !now) return;
    return { kind: "did", what: "read", text: `${done ? "Used" : "Using"} ${titled(input.server)}`, app: input.server, ...!done && { now } };
  }
  if (!done) return now && state.startsWith("input") && words[name] ? { kind: "did", what: "read", text: words[name][0] + aboutWeb(name, input, state), now } : undefined;
  if (name === "set_trigger") return output.status === "armed" ? { kind: "watch", watch: input.id, title: input.description ?? input.id, when: input.when, once: Boolean(input.once && !input.script) } : undefined;
  if (name === "remove_trigger") return { kind: "did", what: "changed", text: "Stopped watching" };
  const { team, other } = remembered(input);
  if (team.length && assistantIn(chat)) return { kind: "taught", text: team.join("\n"), reply };
  if (team.length || other.length) return { kind: "did", what: "remembered", text: `Remembered: ${[...team, ...other].join(" ")}` };
  if (isForgetting(input)) return { kind: "did", what: "changed", text: "Forgot a memory" };
  return words[name] && { kind: "did", what: "read", text: words[name][1] + aboutWeb(name, input, state) };
}

/** What a tool of an MCP server answered: JSON in the first text. */
function answerIn(output: Tool["output"]): Tool["output"] {
  const text = (output as { content?: { text?: string }[] }).content?.[0]?.text;
  if (text === undefined) return output;
  try { return JSON.parse(text); } catch { return {}; }
}

/** A call in an app that somebody built. */
function callEntry({ call, name, state, input, output }: Tool, open: Asking | boolean, now: boolean): Drawn | undefined {
  if (state === "input-streaming" || typeof input.call !== "string") return;
  const asking = typeof open === "object" && "rows" in open ? open : undefined;
  const title = asking?.title ?? output.title ?? titleFrom(input.call), app = asking?.app ?? output.app ?? titleFrom(String(input.app));
  const late = typeof output.error === "string" && output.error.startsWith("The page did not answer");
  if (asking || output.allowed !== undefined || late) {
    const answer = asking ? asking.sending ? "saving" : "waiting" : late ? "none" : output.allowed ? output.error ? "none" : "allowed" : "declined";
    if (answer !== "none" || late) return { kind: "ask", call, tool: name, input, title: `${title} in ${app}`, text: "", rows: rowsIn(input.input), answer };
  }
  if (output.signIn) return { kind: output.signIn === "unset" ? "app-form" : "app-sign-in", app: output.id, title: app };
  if (!state.startsWith("output")) return now ? { kind: "did", what: "read", text: `${app}: ${title}`, now } : undefined;
  return { kind: "did", what: state !== "output-available" || output.error ? "failed" : output.allowed ? "changed" : "read", text: `${app}: ${title}` };
}

/** What a call sends, each part as the person reads it. */
export const rowsIn = (input: unknown): [string, string][] => Object.entries(input ?? {}).map(([name, value]) => [titleFrom(name), typeof value === "string" ? value : JSON.stringify(value, null, 1)]);

/** A step in building one. */
function buildEntry({ call, name, state, input, output }: Tool, open: Asking | boolean, now: boolean): Drawn | undefined {
  const inside = typeof open === "object" && "inside" in open ? open.inside : output.allowed === false ? output.inside : undefined;
  if (inside) return { kind: "ask", call, tool: name, input, title: `Open ${inside}`, text: "It is inside your network.", answer: output.allowed === false ? "declined" : typeof open === "object" && open.sending ? "saving" : "waiting" };
  if (!state.startsWith("output")) return now ? { kind: "did", what: "read", text: input.read ? "Reading what it can do" : "Setting up the app", now } : undefined;
  if (state !== "output-available" || output.error || !output.app) return { kind: "did", what: "failed", text: "Setting up the app" };
  return { kind: output.shows === "sign-in" ? "app-form" : output.shows === "share" ? "app-share" : "app", app: output.app, title: output.title };
}

const madeFrom: [key: string, kind: DocumentKind][] = [["word", "word"], ["markdown", "markdown"], ["sheets", "sheet"], ["slides", "slides"], ["pdf", "pdf"]];
const documentCalls: Record<string, "made" | "changed" | "kept"> = { make_document: "made", change_document: "changed", keep_file: "kept" };

/** The document that was last spoken of, so that the assistant knows which one "it" is. */
export function lastDocument(messages: UIMessage[]): string | undefined {
  for (const { role, parts } of messages.toReversed()) {
    if (role === "user") { const [first] = documentsIn(textOf({ parts } as UIMessage)).documents; if (first) return first.id; }
    const calls = parts.filter(isToolUIPart).map(toolOf).filter(({ name, output }) => (documentCalls[name] || name === "read_document") && output.document);
    if (calls.length) return documentIn(`/documents/${calls.at(-1)!.output.document}`);
  }
}

/** What it searched for left the company, so the person sees it word for word. Of a page they see whose it is. */
function aboutWeb(name: string, { searches, url }: Tool["input"], state: string) {
  if (state === "input-streaming") return "";
  if (name === "search_web" && Array.isArray(searches)) return `: ${searches.join(", ")}`;
  return name === "read_web_page" && typeof url === "string" ? ` on ${url.replace(/^https?:\/\/(?:www\.)?|[/?#].*$/giu, "")}` : "";
}

const written = (input: Tool["input"]) => Object.values(input).filter(value => typeof value === "string").join("\n");
const taking = /\brm\b[^\n;&|]*/gu;
const isForgetting = (input: Tool["input"]) => written(input).includes("/persistent/memory") && written(input).search(/\brm\b[^\n;&|]*\.md\b/u) >= 0;

/** A command that writes a file of the memory, or changes a part of one. */
const writing = /(?<![\d&])>>?\s*["']?[^\s"';|&<>]*\.md\b|\b(?:tee|sed -i)\b[^\n;|]*\.md\b/gu;
/** Only the shell knows what stands here, as in `printf 'description: %s' "$fact"`. */
const filledIn = /%s|\$\{?[a-z_]/iu;

/**
 * What the assistant wrote into its memory, one line for each file. The memory is a folder of files, and the first lines
 * of each say what is in it. One command can write several, from inside the folder too. `team` has what others read.
 */
function remembered(input: Tool["input"]) {
  // printf and echo can also have each line in quotes of its own. It then reads like the lines of one string.
  const text = written(input).replace(/(["'])(description:.+?)\1(?=[\s;)]|$)/gmu, "\\n$2\\n");
  const saved = { team: [] as string[], other: [] as string[] };
  if (!text.includes("/persistent/memory")) return saved;
  const writes = [...text.matchAll(writing)].map(({ 0: { length }, index }) => index + length);
  const save = (line: string, end: number) => {
    // What moves is taken out in one place and written in another, which is the one that counts.
    const folder = [...text.slice(0, end).replace(taking, "").matchAll(/\/persistent\/memory\/(\w+)|(?<![\w./-])(?:\.\.\/)?(personal|team|company)\/[\w./-]+\.md/gu)].at(-1);
    saved[(folder?.[1] ?? folder?.[2]) === "team" ? "team" : "other"].push(line);
  };
  // printf has the lines of a file in one, with the file after them. Otherwise the file comes first.
  for (const { 1: printed, 2: line, index } of text.matchAll(/(^|\\n)description: *(.+?)(?=\\n|$)/gmu)) {
    if (!filledIn.test(line!)) save(line!.trim().replace(/^(["'])(.*)\1$/u, "$2").replaceAll("'\\''", "'"), printed && writes.find(end => end > index) || index);
  }
  // The person can still take it back when the command doesn't show the words.
  if (writes.length && !saved.team.length && !saved.other.length) save("What was just said", writes.at(-1)!);
  return saved;
}
