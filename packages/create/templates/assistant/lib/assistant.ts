import { Chat } from "@ai-sdk/react";
import { littleAgent, LittleAgentError, type AgentTrigger, type ChatSummary, type LittleAgent } from "@little-stack/littledb/agents/client";
import { addInterfaces, withInterfaces } from "@little-ui/ai-sdk/client";
import { interfacesIn, uiPages, type SavedPage } from "@little-ui/react/chat";
import { generateId, getToolName, isToolUIPart, type FileUIPart, type UIMessage, type UIMessageChunk } from "ai";
import { didMessage, didPrompt, isDid } from "../agents/assistant/app-words.ts";
import { asksFirst } from "../agents/assistant/company.ts";
import { hasStarted, helperChat, isHelper, jobsIn, noAnswer, reportPrompt, resultOf, type Job, type Result } from "../agents/assistant/helper-chat.ts";
import { catalog, pageActions } from "../agents/assistant/interfaces.ts";
import { isWoken } from "../agents/assistant/live.ts";
import { assistantIn } from "../agents/assistant/shared.ts";
import type { Presence } from "../components/assistant-mark.tsx";
import type { Part, Sight } from "../components/looking/look.ts";
import type { Thing, Way } from "../components/trying/try.ts";
import type { SharedAssistant } from "./assistants.ts";
import { assistant as ownName } from "./brand.ts";
import type { Built } from "./built-apps/apps.ts";
import type { Answer, Asks } from "./built-apps/call.ts";
import type { Mine } from "./chats.ts";
import { Calls } from "./calls.ts";
import type { DatabaseChange, WhatChanges } from "./databases.ts";
import { documentKind } from "./document-kinds.ts";
import { both, documentIn } from "./document-links.ts";
import { answered, changed, documentCalls } from "./document-tools.ts";
import type { Document } from "./documents.ts";
import { everyChat, everyWatch } from "./every.ts";
import { fileCalled, filesOf, isPicture, nameOf, type GivenFile } from "./files.ts";
import type { Note } from "./notes.ts";
import { fileAddress, fileIds, kindOfFile } from "./page-file-refs.ts";
import { own } from "./places.ts";
import { send } from "./send.ts";
import { upload } from "./upload.ts";
import { isVisible } from "./visible.ts";
import { isWorkflowChat } from "./workflows.ts";
import { Writing } from "./writing.ts";

/** Where the assistant answers. `deployed` is LittleDB, `local` is this computer, and `none` means it is not set up yet. */
export type Place = { kind: "deployed" | "local" | "none"; url: string; feedback: boolean };

export type Opened = {
  chat: Chat<UIMessage>;
  /** When the messages here were last the newest ones. */
  changed?: string;
  /** The first message that came while the person was not looking. */
  away?: string;
  /** LittleDB takes no more messages here, because the person reads other shared notes now. */
  closed?: boolean;
};

/** A message that is not sent yet. */
export type Held = { id: string; text: string; files: FileUIPart[] };

/** What a card asks about an app that somebody built: a call that changes something, or an address inside the network. */
export type Asking = (Asks | { inside: string }) & { /** They allowed it, and it is on its way. */ sending?: boolean };
/** What the app found out before it asks. */
type Question = { asks?: Asking; /** What will change in a database, and what does it once the person allows it. */ would?: WhatChanges; allow?: () => Promise<object> };

export type State = Mine & {
  chats: ChatSummary[];
  /** Conversations the assistant began with its helpers. The person opens them where the assistant asked, and they are never news. */
  helpers: ChatSummary[];
  /** Helpers that gave no answer, such as one that the person stopped. */
  ended: string[];
  watches: AgentTrigger[];
  /** Undefined until the first answer. False means this assistant cannot watch anything. */
  watching?: boolean;
  opened: Record<string, Opened>;
  /** What a shared assistant learned from others since the person last looked, and the last message that was there when they came. */
  news: Record<string, { notes: Note[]; after?: string }>;
  /** Conversations where the assistant is answering now. */
  working: string[];
  /** What the person wrote while the assistant was in the middle of something, by conversation. It reads that next. */
  held: Record<string, Held>;
  /** Tool calls that wait for the person on this page, and the conversation each one is in. */
  questions: Record<string, { chat: string; answer: (answer: object) => void } & Question>;
  /** The page that was saved or opened last in this tab, or the document or the app that the assistant worked on, and the conversation where that was. */
  shown?: { chat: string; kind: "page" | "document" | "app"; id: string; /** A helper made it, while the person may look at something else. */ byHelper?: boolean };
  /** Counts what happened to the apps that people built, so that whatever shows one asks again. */
  appsChanged: number;
  /** The documents that the assistant writes now, by its tool calls. */
  drafts: Record<string, string>;
};

/** LittleDB waits 120 seconds for an answer. The page stops a little earlier, so a late Allow never writes something the assistant doesn't hear about. */
const secondsToAnswer = 115;
/** Less for an app, because it still has to answer after the Allow. */
const secondsForApps = 80;

const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

/** Keeps what the assistant drew. The app does it as the person who is signed in. */
const pages = uiPages("/api/ui");

/** Makes pictures of something, and uses a page. The code for that is large, so it comes with the first time. */
const inThisTab = {
  look: async (sight: Sight, part: Part) => (await import("../components/looking/look.ts")).look(sight, part),
  tryOut: async (thing: Thing, way: Way) => (await import("../components/trying/try.ts")).tryOut(thing, way),
};
type Eyes = { look(sight: Sight, part: Part): Promise<unknown>; tryOut(thing: Thing, way: Way): Promise<unknown> };

/** The app tries and keeps what the assistant wrote for a page, also as that person. */
const functionsOfPages = {
  write_function: (draft: object) => send<object>("POST", "/api/functions", { ...draft, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  read_function: ({ function: id, input }: { function: string; input?: object }) => send<object>("GET", `/api/functions/${encodeURIComponent(id)}${input ? `?${new URLSearchParams({ input: JSON.stringify(input) })}` : ""}`),
  make_input: (draft: object) => send<object>("POST", "/api/inputs", draft),
  read_input: ({ input }: { input?: string }) => send<object>("GET", input ? `/api/inputs/${encodeURIComponent(input)}?came` : "/api/inputs"),
};

/**
 * Everything the pages know about the assistants, in one place that lives as long as the tab. A conversation
 * goes on when the person opens another page. Components read it with `useAssistant`.
 */
export class Assistant {
  #state: State;
  #place: Place;
  #eyes: Eyes;
  /** One for each assistant. They have the same conversations, and each has the key to its own shared notes. */
  #agents = new Map<string, LittleAgent>();
  #opening = new Map<string, Promise<void>>();
  #listeners = new Set<() => void>();
  /** The conversation on the screen. */
  #looking?: string;
  #tokens = new Map<string, { value: Promise<string>; until: number }>();

  constructor(place: Place, mine: Mine, eyes: Partial<Eyes> = {}) {
    this.#place = place;
    this.#eyes = { ...inThisTab, ...eyes };
    this.#state = { ...mine, chats: [], helpers: [], watches: [], opened: {}, news: {}, working: [], held: {}, questions: {}, drafts: {}, ended: [], appsChanged: 0 };
  }

  /** The assistant of a conversation. Made on the first call, because the server draws the page too and has nobody to call. */
  #agentOf(chat: string) {
    const id = whoseChat(chat);
    const { kind, url } = this.#place;
    const agent = this.#agents.get(id) ?? littleAgent(url, { user: kind === "deployed" ? () => this.#userToken(id) : "local" });
    this.#agents.set(id, agent);
    return agent;
  }
  /** For what is the person's own, whichever assistant it began with: their conversations, watches and workflows. */
  get #agent() { return this.#agentOf(""); }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  read = () => this.#state;

  #set(change: Partial<State>) {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }

  /** The person's token for LittleDB, for one assistant. Each message they send gets a new one. */
  #userToken(id: string) {
    const known = this.#tokens.get(id);
    if (known && Date.now() <= known.until) return known.value;
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const value = send<{ token: string }>("POST", "/api/agent-token", { timeZone, here: true, ...id !== own && { assistant: id } }).then(({ token }) => token);
    this.#tokens.set(id, { value, until: Date.now() + 300_000 });
    value.catch(() => this.#tokens.delete(id));
    return value;
  }

  /**
   * Asks what is new. Nothing tells the page that a trigger made the assistant write, so it asks again
   * from time to time. `back` means the person just came back to the tab.
   */
  async refresh({ back = false } = {}) {
    const asked = ++this.#asked;
    const [mine, chats, watches] = await Promise.allSettled([ownChats(), everyChat(this.#agent), everyWatch(this.#agent)]);
    if (this.#isOld("", asked)) return;
    if (mine.status === "fulfilled") {
      const seen = { ...mine.value.seen };
      for (const [chat, turns] of Object.entries(this.#state.seen)) seen[chat] = Math.max(turns, seen[chat] ?? 0);
      this.#set({ ...mine.value, seen });
    }
    if (watches.status === "fulfilled") this.#set({ watches: watches.value.triggers, watching: watches.value.enabled });
    if (chats.status !== "fulfilled") return;
    const before = new Map([...this.#state.chats, ...this.#state.helpers].map(chat => [chat.id, chat]));
    this.#set({ chats: chats.value.filter(({ id }) => !isHelper(id) && !isWorkflowChat(id)), helpers: chats.value.filter(({ id }) => isHelper(id)) });
    await Promise.allSettled(chats.value.map(chat => this.#catchUp(chat, before.get(chat.id), back, asked)));
    this.#markSeen();
    this.#markLearned();
    for (const id of Object.keys(this.#state.opened)) this.#bring(id);
  }

  /** Two questions can be on their way at once, and the answer to the earlier one can come last. It tells nothing new then. */
  #isOld(what: string, asked: number) {
    if (asked < (this.#newest.get(what) ?? 0)) return true;
    this.#newest.set(what, asked);
    return false;
  }
  #asked = 0;
  /** The last question that was answered, for each conversation, and for the list of them under "". */
  #newest = new Map<string, number>();

  /** Loads a conversation again when somebody other than this page added to it. */
  async #catchUp({ id, updatedAt, turns }: ChatSummary, before: ChatSummary | undefined, back: boolean, asked: number) {
    const opened = this.#state.opened[id];
    if (!opened || opened.changed === updatedAt || this.#state.working.includes(id)) return;
    const own = this.#finished.delete(id) && turns <= (before?.turns ?? 0) + 1;
    if (!own) {
      const known = new Set(opened.chat.messages.map(message => message.id));
      const messages = await this.#history(id);
      if (this.#state.working.includes(id) || this.#isOld(id, asked)) return;
      if (!this.#isHalted(id, messages)) {
        opened.chat.messages = messages;
        const watchedLive = this.#looking === id && isVisible() && !back;
        const first = messages.find(message => message.role === "assistant" && !known.has(message.id));
        if (first && !watchedLive) this.#change(id, { away: first.id });
        void this.#goOn(id);
      }
    }
    this.#change(id, { changed: updatedAt });
  }
  /** Conversations where this page's own turn just ended. */
  #finished = new Set<string>();

  #change(id: string, change: Partial<Opened>) {
    this.#set({ opened: { ...this.#state.opened, [id]: { ...this.#state.opened[id]!, ...change } } });
  }

  /** LittleDB keeps what the assistant wrote. What it drew with that is made again here. A conversation nobody wrote in yet is empty. */
  async #history(id: string) {
    const messages = await this.#agent.history(id).catch(error => {
      if (error instanceof LittleAgentError && error.status === 404) return [];
      throw error;
    });
    return addInterfaces(messages, { catalog, pageActions });
  }

  /** Loads a conversation the first time it is shown. A new one has nothing to load. */
  open(id: string) {
    const opening = this.#opening.get(id) ?? this.#load(id);
    this.#opening.set(id, opening);
    opening.catch(() => this.#opening.delete(id));
    return opening;
  }

  async #load(id: string) {
    const listed = this.#state.chats.length > 0;
    // The first time, the list is asked for at the same moment, so the person does not wait for one after the other.
    const [messages] = await Promise.all([this.#history(id), listed || this.refresh()]);
    const summary = [...this.#state.chats, ...this.#state.helpers].find(chat => chat.id === id);
    const news = (summary?.turns ?? 0) - (this.#state.seen[id] ?? 0);
    const answers = messages.filter(({ role }) => role === "assistant");
    const away = news > 0 ? answers.at(-news)?.id ?? answers[0]?.id : undefined;
    const writing = new Writing((call, { id: document }) => {
      this.#set({ drafts: { ...this.#state.drafts, [call]: document } });
      this.#show(id, "document", document);
    });
    // `tools` save and open pages, and need nobody. The ones that ask first wait for the person.
    const waits = (_input: unknown, { toolCallId, signal }: Called) => this.#ask(id, toolCallId, signal);
    const calls = new Calls();
    const watch = (answer: ReadableStream<UIMessageChunk>) => calls.watch(writing.watch(answer), (tool, output, now) => {
      if (tool === "ask_helper" && hasStarted(output)) this.#workFor((output as { helper: string }).helper);
      if (!isHelper(id) || !now) return;
      const { pageId, version, document } = (output ?? {}) as { pageId?: string; version?: number; document?: string };
      if (tool === "save_page" && pageId) this.#show(id, "page", pageAddress(pageId, version!));
      if ((tool === "change_document" || tool === "ask_database") && document) this.#show(id, "document", document);
    });
    const transport = withInterfaces(interfaces => {
      // The app waits for a page that says so.
      const here = <Input,>(run: (input: Input, call: Called) => unknown) => (input: Input, call: Called) => {
        send("POST", "/api/helpers", { doing: call.toolCallId }).catch(() => {});
        return run(input, call);
      };
      const pictures = { look: here(this.#lookFrom(id)), try_page: here(this.#tryFrom(id)) };
      const tools = { ...interfaces, ...functionsOfPages, ...this.#documentsFrom(id, writing), ...this.#databasesFrom(id), ...this.#appsFrom(id), ...pictures, ...Object.fromEntries(asksFirst.map(tool => [tool, waits])) };
      if (!isHelper(id)) return this.#agentOf(id).transport({ tools });
      // The app does what a helper calls for. Only the pictures it can't make, so those come from here.
      const others = Object.fromEntries(Object.keys(tools).map(tool => [tool, () => new Promise<never>(() => {})]));
      return this.#agentOf(id).transport({ tools: { ...others, look: calls.once(pictures.look), try_page: calls.once(pictures.try_page) }, runToolsOnReconnect: true });
    }, { catalog, pageActions, messages, pages: this.pagesFrom(id) });
    let turns = 0;
    // The person can send a message while the page still asks whether an earlier answer goes on.
    let looking: Promise<unknown> | undefined, sending = false;
    const begins = () => {
      turns = this.#turns(id);
      this.#newest.set(id, ++this.#asked);
      this.#works(id, true);
    };
    const chat = new Chat<UIMessage>({
      id, messages,
      transport: {
        sendMessages: async options => {
          sending = true;
          this.#halted.delete(id);
          begins();
          // Stop ends the answer and not the message. LittleDB gets that in any case, so `stopped` ends the call only after it.
          const stopped = options.abortSignal!, call = new AbortController();
          const before = this.#sending.get(id);
          const sent = (async () => {
            await looking;
            await before;
            // So a new role or team counts from the next message.
            this.#tokens.delete(whoseChat(id));
            const answer = await transport.sendMessages({ ...options, abortSignal: call.signal });
            if (isHelper(id)) this.#workFor(id);
            return answer;
          })();
          const there = sent.then(() => whenStopped(stopped, () => call.abort(stopped.reason)), () => {}).then(() => {
            if (this.#sending.get(id) === there) this.#sending.delete(id);
          });
          this.#sending.set(id, there);
          return watch(await Promise.race([sent, new Promise<never>((_, leave) => whenStopped(stopped, () => leave(stopped.reason)))]));
        },
        reconnectToStream: async options => {
          // The person asked for nothing here, so a call that fails is not theirs to see.
          const answer = looking = transport.reconnectToStream(options).catch(() => null);
          const stream = await answer;
          if (stream) begins();
          else if (!sending) this.#works(id, false);
          return stream && watch(stream);
        },
      },
      onFinish: ({ isAbort, isError }) => {
        // An answer that the page only reads can have begun after it loaded the conversation, so it loads that again.
        if (sending) this.#finished.add(id);
        sending = false;
        const left = writing.leave();
        if (left.length) this.#set({ drafts: Object.fromEntries(Object.entries(this.#state.drafts).filter(([call]) => !left.includes(call))) });
        this.#talked.add(whoseChat(id));
        this.#works(id, this.#leaving.has(id));
        // The new count comes with the list, and the person can be gone before that.
        if (!isAbort && !isError) this.#markSeen(id, turns + 1);
        // After a Stop, `stop` asks once LittleDB has heard of it.
        if (!isAbort) void this.refresh();
      },
      onError: error => {
        if (error instanceof LittleAgentError && error.status === 409) this.#change(id, { closed: true });
      },
    });
    // A list that came first notices whatever is added after it. One that came beside the messages may know of
    // more than they hold, so the next refresh loads them again.
    this.#set({ opened: { ...this.#state.opened, [id]: { chat, changed: listed ? summary?.updatedAt : undefined, away } } });
    void this.#goOn(id);
    this.#bring(id);
  }

  /** Tells the app that a helper has begun, so that it does what the helper calls for. It goes on when this page is closed. */
  #workFor(helper: string) {
    send("POST", "/api/helpers", { helper, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).catch(() => {});
  }

  /** The person closes the page or looks at something else. When the assistant still answers, the app goes on with what it asks helpers for. */
  leave() {
    for (const [left, { chat }] of Object.entries(this.#state.opened)) {
      // A browser that closes the page can end the answer first, and then it has failed here.
      const open = this.#state.working.includes(left) || chat.status === "error", message = chat.messages.findLast(({ role }) => role === "user")?.id;
      if (open && message && !isHelper(left)) send("POST", "/api/helpers", { left, message, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, { keepalive: true }).catch(() => {});
    }
  }

  /** Brings the results of helpers that the assistant didn't wait for, once all of them that it asked together are done. */
  #bring(id: string) {
    const opened = this.#state.opened[id];
    if (!opened || isHelper(id) || isClosed(this.#state, id)) return;
    for (const job of jobsIn(id, opened.chat.messages)) {
      // The person stopped all of them. When they tell one something else, it goes on, and so does this.
      if (this.#bringing.has(job.id) || job.helpers.every(({ chat }) => this.#state.ended.includes(chat))) continue;
      this.#bringing.add(job.id);
      this.#bringJob(opened.chat, job).catch(() => {}).finally(() => this.#bringing.delete(job.id));
    }
  }
  /** What this page brings, or brought. */
  #bringing = new Set<string>();

  async #bringJob(chat: Chat<UIMessage>, job: Job) {
    const { id } = chat, here = { chat: id, job: job.id };
    // The app does it when this page is closed before they are done.
    send("POST", "/api/helpers", { ...here, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).catch(() => {});
    const results = await Promise.all(job.helpers.map(helper => this.#resultOf(helper)));
    const text = reportPrompt(job, results);
    if (!text) return;
    while (jobsIn(id, chat.messages).some(each => each.id === job.id)) {
      // What the assistant writes now it finishes first.
      const free = async () => { while (this.#state.working.includes(id) || this.#telling.has(id)) await pause(50); };
      await free();
      const { yours } = await send<{ yours: boolean }>("POST", "/api/helpers", { ...here, take: true });
      await free();
      if (yours) {
        this.#works(id, true);
        return void await chat.sendMessage({ id: job.id, parts: [{ type: "text", text }] });
      }
      // Another tab brings them, or the app does.
      await pause(3000);
      await this.refresh();
    }
  }

  #ends(helper: string, ended: boolean) {
    const others = this.#state.ended.filter(each => each !== helper);
    this.#set({ ended: ended ? [...others, helper] : others });
  }

  async #resultOf({ chat: id, task }: Job["helpers"][number]): Promise<Result> {
    await this.follow(id, task, new AbortController().signal);
    const { chat } = this.#state.opened[id]!;
    for (let looks = 1, had = 0; ; looks++) {
      while (this.#state.working.includes(id) || this.#telling.has(id)) await pause(50);
      // A helper that failed looks for a moment as if it still worked, so only what it did counts.
      const has = chat.messages.flatMap(({ parts }) => parts).length;
      if (has > had) looks = 1;
      had = has;
      const result = resultOf(chat.messages, task);
      // A page that lost the stream, or that stopped it, has only a part of the answer.
      if (result.answer && !chat.error && !this.#isHalted(id, chat.messages)) return result;
      // The person sees at once that it was stopped. They can still tell it something else, so the assistant hears of it later.
      if (result.error || looks === 6) this.#ends(id, true);
      if (looks === 6) return { error: noAnswer, ...resultOf(await this.#history(id), task) };
      await pause(1000);
      if (this.#state.working.includes(id) || this.#isHalted(id, chat.messages)) continue;
      chat.messages = await this.#history(id);
      void this.#goOn(id);
    }
  }

  /** Shows the rest of an answer that LittleDB is still writing. The page was closed in the middle of it, or a watch began it. */
  async #goOn(id: string) {
    const { chat } = this.#state.opened[id]!;
    if (this.#isHalted(id, chat.messages)) return;
    // It looks as if the answer goes on until LittleDB says that it does not. After one that failed on this page
    // the person knows already, and can write their next message at once. So they do after one that they stopped.
    if (cutOff(chat.messages) && !chat.error && !isStopped(lastAsked(chat.messages)!)) this.#works(id, true);
    await chat.resumeStream();
  }

  /** Shows a helper at work. The assistant begins the conversation, so the page may be here a moment before its `task`. */
  async follow(id: string, task: string, signal: AbortSignal) {
    await this.open(id);
    const { chat } = this.#state.opened[id]!;
    for (let wait = 500; !signal.aborted && !chat.messages.some(message => message.id === task); wait = Math.min(wait * 1.5, 10_000)) {
      await new Promise(resolve => setTimeout(resolve, wait));
      const messages = await this.#history(id);
      if (!messages.some(message => message.id === task)) continue;
      // The answer can be here before the task that it answers.
      const known = new Set(messages.map(({ id }) => id));
      chat.messages = [...messages, ...chat.messages.filter(({ id }) => !known.has(id))];
      if (!this.#state.working.includes(id)) void this.#goOn(id);
    }
  }

  /** Gives the assistant a file for a message in this conversation. The message carries what comes back. `address` shows the file in this tab. */
  async giveFile(id: string, file: File, address: string, signal?: AbortSignal): Promise<FileUIPart> {
    const part = await this.#agentOf(id).uploadFile(id, file, { signal });
    this.#files.set(part.url, Promise.resolve(address));
    return part;
  }

  /** An address in this tab for a file of a conversation. */
  addressOf(id: string, { url }: FileUIPart) {
    const address = this.#files.get(url) ?? this.#agentOf(id).readFile(id, { url }).then(URL.createObjectURL);
    this.#files.set(url, address);
    address.catch(() => this.#files.delete(url));
    return address;
  }
  /** The files that were shown in this tab. A file's name is the hash of what is in it, so it never changes. */
  #files = new Map<string, Promise<string>>();

  /**
   * Gives the assistant, or a helper, the person's words, also while it answers. What it thinks or writes ends there, and
   * it goes on from the words. What it does, such as saving a page, it finishes first, so nothing of that is lost.
   */
  async tell(id: string, text: string, files: FileUIPart[] = [], name: string = generateId()) {
    // The person says something else instead of Allow.
    for (const { chat, answer } of Object.values(this.#state.questions)) if (chat === id) answer({ saved: false });
    if (isHelper(id)) this.#ends(id, false);
    const before = this.#state.held[id];
    this.#hold(id, before && !isDid(before)
      ? { ...before, text: both(before.text, text), files: [...before.files, ...files] }
      : { id: name, text, files });
    if (this.#telling.has(id)) return;
    this.#telling.add(id);
    this.#hurried.delete(id);
    const { chat } = this.#state.opened[id]!;
    const works = () => this.#state.working.includes(id);
    while (works() && isDoing(chat.messages) && this.#state.held[id] && !this.#hurried.has(id)) await new Promise(resolve => setTimeout(resolve, 50));
    if (works() && this.#state.held[id]) {
      // Until the words are sent, nothing here may go back to reading the answer that has to end.
      this.#leaving.add(id);
      await this.halt(id, true).catch(() => {});
      this.#leaving.delete(id);
      if (!this.#state.held[id]) this.#works(id, false);
    }
    this.#telling.delete(id);
    const held = this.#state.held[id];
    if (!held) return;
    this.#works(id, true);
    const answer = chat.sendMessage({ id: held.id, parts: [...held.files, ...held.text ? [{ type: "text" as const, text: held.text }] : []] });
    this.#hold(id);
    await answer;
  }
  /** Conversations where the person's words are on their way. More words go along with them. */
  #telling = new Set<string>();
  /** Conversations that are between the person's words and the answer they stopped. */
  #leaving = new Set<string>();
  /** Conversations where the person doesn't want to wait until the assistant is through with what it does now. */
  #hurried = new Set<string>();

  hurry(id: string) {
    this.#hurried.add(id);
  }

  #hold(id: string, words?: Held) {
    const { [id]: _, ...held } = this.#state.held;
    this.#set({ held: words ? { ...held, [id]: words } : held });
  }

  /** The person pressed Stop. Gives back what the assistant has not read yet. */
  stop(id: string) {
    const held = this.#state.held[id];
    this.#hold(id);
    void this.halt(id).catch(() => {}).then(() => this.refresh());
    return held;
  }

  /** Stops an answer at once, and those of the helpers that it waits for. With `steer` the person writes more to what they asked, and didn't give it up. */
  async halt(id: string, steer = false) {
    const { chat } = this.#state.opened[id]!;
    const asked = lastAsked(chat.messages);
    if (asked) this.#halted.set(id, asked.id);
    if (isHelper(id) && !steer) this.#ends(id, true);
    const helpers = [...helpersAtWork(id, chat.messages), ...steer ? [] : jobsIn(id, chat.messages.slice(-1)).flatMap(({ helpers }) => helpers.map(({ chat }) => chat))].filter(each => this.#state.opened[each]);
    const sending = this.#sending.get(id);
    // From here on nothing is added to the answer on the page.
    const stopped = chat.stop(), shown = textLength(chat.messages.at(-1));
    // The page only stops reading. LittleDB has to hear that the answer ends, and which one.
    const end = async () => asked && this.#agentOf(id).stopChat(id, asked.id, { shown, steer });
    await Promise.all([stopped, end(), ...helpers.map(each => this.halt(each))]);
    if (!sending) return;
    // It heard that perhaps before it had the message.
    await sending;
    await end();
  }
  /** Conversations where the person's message is on its way to LittleDB, until it is there. */
  #sending = new Map<string, Promise<void>>();

  /**
   * The message whose answer the person stopped, by conversation. An older LittleDB takes some seconds to end the answer. A
   * page that read it again in that time would keep it going, so what the person sees stays as it was when they stopped it.
   */
  #halted = new Map<string, string>();

  #isHalted(id: string, messages: UIMessage[]) {
    return this.#halted.has(id) && this.#halted.get(id) === lastAsked(messages)?.id;
  }

  #works(id: string, works: boolean) {
    const others = this.#state.working.filter(each => each !== id);
    this.#set({ working: works ? [...others, id] : others });
  }

  #forget(toolCallId: string) {
    const { [toolCallId]: _, ...questions } = this.#state.questions;
    this.#set({ questions });
  }

  /** Waits until the person answers. When they don't, the assistant hears it from LittleDB and not from here. */
  #ask(chat: string, toolCallId: string, signal?: AbortSignal, question: Question = {}, seconds = secondsToAnswer) {
    return new Promise<object>(resolve => {
      const forget = () => {
        clearTimeout(timer);
        this.#forget(toolCallId);
      };
      const timer = setTimeout(forget, seconds * 1000);
      signal?.addEventListener("abort", forget, { once: true });
      this.#set({ questions: { ...this.#state.questions, [toolCallId]: { ...question, chat, answer: answer => { forget(); resolve(answer); } } } });
    });
  }

  /** The pages, for the assistant and for the button under an interface. What is saved or opened in a conversation shows beside it. */
  pagesFrom(chat: string): typeof pages {
    const show = <Page extends SavedPage | undefined>(page: Page) => {
      if (page) this.#show(chat, "page", pageAddress(page.id, page.version));
      return page;
    };
    return { ...pages, get: async id => show(await pages.get(id)), save: async draft => show(await pages.save(draft)) };
  }

  /** It opens beside the conversation. What a helper makes opens beside the one that it helps in. */
  #show = (chat: string, kind: "page" | "document" | "app", id: string) => this.#set({ shown: isHelper(chat)
    ? { chat: this.#state.open[whoseChat(chat)]?.chat ?? chat, kind, id, byHelper: true } : { chat, kind, id } });

  /** What the assistant does with the databases of the pages, also as the person who is signed in. */
  #databasesFrom(chat: string) {
    type Asked = { database: string };
    const route = (database: string) => `/api/databases/${encodeURIComponent(database)}`, { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return {
      find_databases: ({ database }: Partial<Asked>) => send<object>("GET", `/api/databases${database ? `?${new URLSearchParams({ database })}` : ""}`),
      ask_database: async ({ database, ...question }: Asked & { sql: string; excel?: string }) => {
        const answer = await send<{ document?: Document }>("POST", `${route(database)}/ask`, { ...question, timeZone });
        if (answer.document) this.#show(chat, "document", answer.document.id);
        return answered(answer);
      },
      change_database: async ({ database, ...change }: Asked & DatabaseChange, { toolCallId, signal }: Called) => {
        const began = Date.now(), changes = `${route(database)}/changes`, { allow, ...would } = await send<WhatChanges & { allow: string }>("POST", changes, { ...change, timeZone });
        return this.#ask(chat, toolCallId, signal, { would, allow: () => send("POST", changes, { allow }) }, secondsToAnswer - (Date.now() - began) / 1000);
      },
    };
  }

  /** What the assistant does with documents. The app does it as the person who is signed in, so it reaches only what they may open. */
  #documentsFrom(chat: string, writing: Writing) {
    const done = <Made extends { document: Document }>(made: Made) => { this.#show(chat, "document", made.document.id); return made; };
    const route = (document: string) => `/api/documents/${encodeURIComponent(document)}/changes`;
    return {
      ...documentCalls({
        find: words => send("GET", `/api/documents?${new URLSearchParams({ search: words })}`),
        read: (document, part) => send("GET", `${route(document)}?${new URLSearchParams(Object.entries(part).map(([key, value]) => [key, String(value)]))}`),
        make: async (draft, call) => {
          try { return done(await writing.finish(call, draft)); } finally {
            const { [call]: _, ...drafts } = this.#state.drafts;
            this.#set({ drafts });
          }
        },
        change: async (document, changes) => done(await send("POST", route(document), { changes })),
      }),
      keep_file: async ({ name }: { name: string }) => {
        const found = fileCalled(this.#state.opened[chat]!.chat.messages, name);
        if (!found) throw new Error(`There is no file "${name}" in this conversation.`);
        return changed(done({ document: await this.keepFile(chat, found.file, found.inside) }));
      },
    };
  }

  /** What the assistant does with the apps that people built. The app makes each call as this person, so no key and no token comes through here. */
  #appsFrom(chat: string) {
    const allows = async (asks: Asking, { toolCallId, signal }: Called) => {
      const { allow } = await this.#ask(chat, toolCallId, signal, { asks }, secondsForApps) as { allow?: boolean };
      // The card stays as it is until the app has answered.
      if (allow) this.#set({ questions: { ...this.#state.questions, [toolCallId]: { chat, asks: { ...asks, sending: true }, answer: () => {} } } });
      return allow === true;
    };
    return {
      find_app_calls: ({ query, app }: { query: string; app?: string }) => send<object>("GET", `/api/built-apps/calls?${new URLSearchParams({ query, ...app && { app } })}`),
      call_app: async ({ app, ...asked }: { app: string; call: string; input?: object }, called: Called) => {
        const route = `/api/built-apps/${encodeURIComponent(app)}/calls`;
        try {
          const first = await send<Answer | { asks: Asks }>("POST", route, asked);
          if (!("asks" in first)) return first;
          const { asks } = first, about = { app: asks.app, title: asks.title };
          return await allows(asks, called) ? { ...await send<Answer>("POST", route, { ...asked, allowed: asks.id }), allowed: true }
            : { ...about, allowed: false, note: "The person didn't allow it, so nothing was sent." };
        } finally {
          this.#forget(called.toolCallId);
          this.appsChanged();
        }
      },
      build_app: async (draft: { read?: string }, called: Called) => {
        const file = draft.read && this.#state.opened[chat]!.chat.messages.flatMap(filesOf).findLast(({ filename }) => filename === draft.read!.trim());
        const text = file ? await (await fetch(await this.addressOf(chat, file))).text() : undefined;
        const allowed: string[] = [];
        for (;;) {
          const built = await send<Built | { asks: { inside: string } }>("POST", "/api/built-apps", { ...draft, text, allowed }).catch(error => { this.#forget(called.toolCallId); throw error; });
          if ("asks" in built) {
            const { inside } = built.asks;
            if (!await allows(built.asks, called)) return { inside, allowed: false, note: `The person didn't allow ${inside}, which is inside their network. Nothing was sent there.` };
            allowed.push(inside);
            continue;
          }
          this.#forget(called.toolCallId);
          this.appsChanged();
          this.#show(chat, "app", built.app);
          return { ...built, ...allowed.length && { inside: allowed.at(-1), allowed: true } };
        }
      },
    };
  }

  /** Something happened to an app that somebody built, here or in the window where the person signed in. */
  appsChanged = () => this.#set({ appsChanged: this.#state.appsChanged + 1 });

  /** The person did something on the page that the assistant waits for, such as signing in. It goes on from there. `what` ends the sentence "the person …". */
  did(id: string, what: string) {
    // Their own words say more, and the assistant reads those next.
    if (this.#state.held[id] && !isDid(this.#state.held[id])) return;
    return this.tell(id, didPrompt(what), [], didMessage());
  }

  /** Shows the assistant what the person sees: something it drew here, a document, a page, or what somebody put into one. */
  #lookFrom(chat: string) {
    return async ({ at, ...part }: { at: string } & Part) => {
      const drawn = this.#drawnIn(chat, at);
      if (drawn) return this.#eyes.look(drawn, part);
      const files = fileIds(at);
      if (files.length) return this.#eyes.look(await uploadsToSee(files), part);
      const id = documentIn(at) ?? documentIn(`/documents/${at}`);
      const document = id && await send<Document>("GET", `/api/documents/${id}`).catch(() => undefined);
      if (document) {
        const response = await fetch(`/api/documents/${id}/file`);
        if (!response.ok) throw new Error("The document could not be opened.");
        return this.#eyes.look({ kind: document.kind, name: `"${document.name}", version ${document.version}`, file: new Uint8Array(await response.arrayBuffer()) }, part);
      }
      const given = fileCalled(this.#state.opened[chat]!.chat.messages, at);
      if (given) {
        const name = nameOf(given), kind = documentKind(name) ?? (isPicture({ mediaType: "", filename: name }) ? "picture" : undefined);
        if (!kind) throw new Error(`"${name}" can't be drawn. Only Word, Excel, PowerPoint, PDF, Markdown and pictures can.`);
        return this.#eyes.look({ kind, name: `"${name}"`, file: await this.#bytesOf(chat, given) }, part);
      }
      const page = await this.#pageAt(at);
      if (!page) throw new Error(`There is no document, file, page or interface "${at}" that this person can open.`);
      return this.#eyes.look(page, part);
    };
  }

  /** Lets the assistant use a copy of a page, or of something it drew here. */
  #tryFrom(chat: string) {
    return async ({ at, ...way }: { at: string } & Way) => {
      const thing = this.#drawnIn(chat, at) ?? await this.#pageAt(at);
      if (!thing) throw new Error(`There is no page or interface "${at}" that this person can open.`);
      return this.#eyes.tryOut(thing, way);
    };
  }

  #drawnIn(chat: string, at: string): Thing | undefined {
    const drawn = interfacesIn(this.#state.opened[chat]!.chat.messages, "in-place").get(at);
    return drawn?.source ? { kind: "interface", name: "What you drew", source: drawn.source, data: drawn.data } : undefined;
  }
  async #pageAt(at: string): Promise<Thing | undefined> {
    const page = await pages.get(at.split("/").at(-1)!).catch(() => undefined);
    return page && { kind: "interface", name: `The page "${page.title}"`, page: page.id, source: page.source, data: page.data };
  }

  /** Makes a document of a file in the conversation, or of one in a zip there. The same file is the same document each time. */
  async keepFile(chat: string, file: FileUIPart, inside?: string) {
    const data = await this.#bytesOf(chat, { file, inside });
    return upload(new File([data], nameOf({ file, inside }), { type: inside ? "" : file.mediaType }), `file:${file.url}${inside ? `/${inside}` : ""}`);
  }
  async #bytesOf(chat: string, { file, inside }: GivenFile) {
    const data = new Uint8Array(await (await fetch(await this.addressOf(chat, file))).arrayBuffer());
    return inside ? (await import("./zips.ts")).fileInZip(data, inside) : data;
  }

  /** The person looks at this conversation now, or at none. */
  look(id?: string) {
    const before = this.#looking;
    if (before && before !== id) {
      if (this.#state.opened[before]) this.#change(before, { away: undefined });
      this.#leave(whoseChat(before));
    }
    this.#looking = id;
    this.#markSeen();
    this.#markLearned();
  }

  /** Asks what others taught the assistant on the screen. Asking also says that the person has seen it. */
  #markLearned() {
    const here = this.#looking && this.#state.opened[this.#looking];
    const id = here && whoseChat(this.#looking!);
    if (id && isVisible() && this.#state.assistants.some(each => each.id === id && each.fresh)) void this.#learn(id, here.chat);
  }

  async #learn(id: string, { messages }: Chat<UIMessage>) {
    this.#talked.delete(id);
    this.#set({ assistants: this.#state.assistants.map(each => each.id === id ? { ...each, fresh: false } : each) });
    const { news } = await send<{ news: Note[] }>("POST", `/api/assistants/${id}`, { leaving: false }).catch(() => ({ news: [] }));
    if (!news.length) return;
    const { notes, after } = this.#state.news[id] ?? { notes: [], after: messages.at(-1)?.id };
    this.#set({ news: { ...this.#state.news, [id]: { notes: [...news, ...notes.filter(note => !news.some(each => each.id === note.id))], after } } });
  }

  #leave(id: string) {
    const { [id]: _, ...news } = this.#state.news;
    this.#set({ news });
    // What this person taught it just now is no news to them.
    if (id !== own && this.#talked.delete(id)) void send("POST", `/api/assistants/${id}`, { leaving: true }).catch(() => {});
  }
  /** Assistants the person talked with since this page last asked what they learned. */
  #talked = new Set<string>();

  #turns(chat?: string) {
    return this.#state.chats.find(({ id }) => id === chat)?.turns ?? 0;
  }

  #markSeen(chat = this.#looking, turns = this.#turns(chat)) {
    if (!chat || chat !== this.#looking || !this.#state.opened[chat] || !isVisible() || turns <= (this.#state.seen[chat] ?? 0)) return;
    this.#set({ seen: { ...this.#state.seen, [chat]: turns } });
    void send("POST", "/api/chats", { chat, turns }).catch(() => {});
  }

  /** One watch with its last checks. */
  watch = (id: string) => this.#agent.triggers.get(id);

  async changeWatch(id: string, change: "pause" | "resume" | "remove") {
    await this.#agent.triggers[change](id);
    await this.refresh();
  }

  /** Lets a page wake the person's own assistant, or not. */
  async letWake(page: string, wakes: boolean) {
    await send("PATCH", `/api/pages/${page}`, { wakes, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    this.#set(await ownChats());
  }

  /** Lets their own page do things by itself, or stops that. */
  async letRun(page: string, runs: boolean) {
    await send("PATCH", `/api/pages/${page}`, { paused: !runs });
    this.#set(await ownChats());
  }

  /** The workflows this person can run: their own, and what others share with them. Only LittleDB keeps those. */
  workflows = () => this.#agent.workflows.list();
  /** One workflow with its steps and the person's last runs. Undefined when it is gone. */
  workflow = (name: string) => this.#agent.workflows.get(name).catch(error => {
    if (error instanceof LittleAgentError && error.status === 404) return undefined;
    throw error;
  });
  deleteWorkflow = (name: string) => this.#agent.workflows.remove(name);
}

type Called = { toolCallId: string; signal?: AbortSignal };

/** Files that somebody put into a page, as this person may open them. Several are photos, side by side. */
async function uploadsToSee(ids: string[]): Promise<Sight> {
  const found = await Promise.all(ids.map(async id => {
    const response = await fetch(fileAddress(id));
    if (!response.ok) throw new Error((await response.json().catch(() => null) as { message?: string } | null)?.message ?? "The file could not be opened.");
    const name = decodeURIComponent(response.headers.get("content-disposition")!.split("UTF-8''")[1]!), kind = kindOfFile({ name, type: response.headers.get("content-type")! });
    if (!kind || ids.length > 1 && kind !== "picture") throw new Error(kind ? `"${name}" is no photo. Look at it alone.` : `"${name}" has nothing to look at. read_document may have its words.`);
    return { name: `"${name}"`, kind, file: new Uint8Array(await response.arrayBuffer()) };
  }));
  return found.length === 1 ? found[0]! : { kind: "pictures", name: `${found.length} photos`, pictures: found.map(({ name, file }, at) => ({ name: `${name}, ${ids[at]}`, file })) };
}

function whenStopped(signal: AbortSignal, run: () => void) {
  if (signal.aborted) run();
  else signal.addEventListener("abort", run, { once: true });
}

/** How much of an answer the person sees. LittleDB keeps no more of it, though the assistant wrote on until it heard of the Stop. */
const textLength = (answer?: UIMessage) => answer?.role === "assistant" ? answer.parts.reduce((length, part) => length + (part.type === "text" ? part.text.length : 0), 0) : 0;

const lastAsked = (messages: UIMessage[]) => messages.findLast(({ role }) => role === "user");

/** Such a call ends the answer: the person signs in to an app before the assistant goes on. The harness gives it in place of the app's tools. */
export const asksToConnect = (output: unknown) => (output as { type?: string } | null | undefined)?.type === "little.mcp.connect";

/** So does one about an app that somebody built, when the person has to sign in, fill in the form or choose who has it. */
const waitsForPerson = (output: unknown) => { const { signIn, shows } = (output ?? {}) as { signIn?: unknown; shows?: unknown }; return typeof signIn === "string" || typeof shows === "string"; };

/** The calls of tools that are not over yet. The assistant writes them, or they run. */
const callsNow = (messages: UIMessage[]) => messages.at(-1)?.role === "assistant"
  ? messages.at(-1)!.parts.filter(isToolUIPart).filter(({ state }) => state === "input-streaming" || state === "input-available") : [];

/** The assistant is in the middle of something other than writing its answer. */
export const isDoing = (messages: UIMessage[]) => callsNow(messages).length > 0;

/** The conversations with the helpers that an answer waits for. */
const helpersAtWork = (id: string, messages: UIMessage[]) => callsNow(messages).flatMap(call =>
  getToolName(call) === "ask_helper" && call.state === "input-available" ? helperChat(id, call.toolCallId, (call.input as { helper?: string }).helper) : []);

/** True when the person's last message has no answer, or one that stopped halfway. A finished answer ends with words, or asks for a sign-in. */
export function cutOff(messages: UIMessage[]) {
  const asked = messages.findLast(({ role }) => role === "user");
  if (!asked || startedBy(asked) || isWoken(asked)) return false;
  const last = messages.at(-1)!;
  const end = last.parts.findLast(part => part.type === "text" || part.type === "step-start" || isToolUIPart(part));
  if (end && isToolUIPart(end) && end.state === "output-available" && (asksToConnect(end.output) || hasStarted(end.output) || waitsForPerson(end.output))) return false;
  return last === asked || end?.type !== "text" || end.state === "streaming";
}

/** Names one version of a page, for what stands beside the conversation. */
export const pageAddress = (id: string, version: number) => `${id}@${version}`;

/** What LittleDB says about a message. */
const about = ({ metadata }: UIMessage) => (metadata as { littledb?: { startedBy?: { kind: "trigger" | "schedule"; id: string; at?: string }; stopped?: boolean } } | undefined)?.littledb;

/** What made the assistant write when it was not the person. */
export const startedBy = (message: UIMessage) => about(message)?.startedBy;

/** The person stopped the answer to this message, and gave it up. */
export const isStopped = (message: UIMessage) => about(message)?.stopped === true;

/** The id of the assistant a conversation is with. */
export const whoseChat = (chat: string) => assistantIn(chat) ?? own;

/** What the pages show of the assistant a conversation is with. Undefined when the person doesn't have it any more. */
export function whoIs({ assistants }: Pick<State, "assistants">, id: string): { id: string; name: string; stone: number; shared?: SharedAssistant } | undefined {
  if (id === own) return { id, name: ownName, stone: 0 };
  const shared = assistants.find(each => each.id === id);
  return shared && { id, name: shared.name, stone: shared.stone, shared };
}

/** What an assistant does for this person now. */
export function presenceOf({ working, watches, wakes }: Pick<State, "working" | "watches" | "wakes">, id: string): Presence {
  if (working.some(chat => whoseChat(chat) === id)) return "working";
  if (id === own && wakes.some(({ on }) => on)) return "watching";
  return watches.some(({ status, chatId }) => status === "armed" && whoseChat(chatId ?? "") === id) ? "watching" : "idle";
}

/** A person's conversation with one assistant, and the earlier ones that it took the place of. The last one is first. */
export const chatsWith = ({ chats }: Pick<State, "chats">, id: string) =>
  chats.filter(chat => whoseChat(chat.id) === id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

/** The assistant, or a helper of its, changes this page now. */
export function changesPage({ working, ended, opened }: State, chat: string, page: string) {
  return working.includes(chat) || jobsIn(chat, opened[chat]?.chat.messages ?? []).some(({ helpers }) => helpers.some(({ chat, about }) => about.includes(`/pages/${page}`) && !ended.includes(chat)));
}

/** An earlier conversation can only be read, and so can one that a helper had in it. */
export function isClosed({ open, helpers, opened }: State, id: string) {
  if (opened[id]?.closed) return true;
  const now = open[whoseChat(id)];
  if (!isHelper(id)) return now !== undefined && now.chat !== id;
  const begun = helpers.find(chat => chat.id === id)?.createdAt;
  return begun !== undefined && Date.parse(begun) < (now?.since ?? 0);
}

/** Something here waits for the person: a message they have not read, or a question. */
export function isNew({ seen, questions }: State, { id, turns }: ChatSummary) {
  return turns > (seen[id] ?? 0) || Object.values(questions).some(({ chat, asks }) => chat === id && !asks?.sending);
}

async function ownChats() {
  const response = await fetch("/api/chats");
  if (!response.ok) throw new Error(`The app answered ${response.status}.`);
  return await response.json() as Mine;
}
