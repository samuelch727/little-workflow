import { Chat } from "@ai-sdk/react";
import { littleAgent, LittleAgentError, type AgentTrigger, type ChatSummary, type LittleAgent } from "@little-stack/littledb/agents/client";
import { isToolUIPart, type UIMessage } from "ai";
import type { Mine } from "./chats.ts";
import { send } from "./send.ts";

/** Where the assistant answers. `deployed` is LittleDB, `local` is this computer, and `none` means it is not set up yet. */
export type Place = { kind: "deployed" | "local" | "none"; url: string; feedback: boolean };

export type Opened = {
  chat: Chat<UIMessage>;
  /** When the messages here were last the newest ones. */
  changed?: string;
  /** The first message that came while the person was not looking. */
  away?: string;
  /** LittleDB takes no more messages here, because the team reads other notes now. */
  closed?: boolean;
};

export type State = Mine & {
  chats: ChatSummary[];
  watches: AgentTrigger[];
  /** Undefined until the first answer. False means this assistant cannot watch anything. */
  watching?: boolean;
  opened: Record<string, Opened>;
  /** Conversations where the assistant is answering now. */
  working: string[];
  /** Tool calls that wait for the person on this page, and the conversation each one is in. */
  questions: Record<string, { chat: string; answer: (answer: object) => void }>;
};

/** LittleDB waits 120 seconds for an answer. The page stops a little earlier, so a late Allow never writes something the assistant doesn't hear about. */
const secondsToAnswer = 115;

/**
 * Everything the pages know about the assistant, in one place that lives as long as the tab. A conversation
 * goes on when the person opens another page. Components read it with `useAssistant`.
 */
export class Assistant {
  #state: State;
  #place: Place;
  #made?: LittleAgent;
  #opening = new Map<string, Promise<void>>();
  #listeners = new Set<() => void>();
  /** The conversation on the screen. */
  #looking?: string;
  #token?: { value: Promise<string>; until: number };

  constructor(place: Place, mine: Mine) {
    this.#place = place;
    this.#state = { ...mine, chats: [], watches: [], opened: {}, working: [], questions: {} };
  }

  /** Made on the first call, because the server draws the page too and has nobody to call. */
  get #agent() {
    const { kind, url } = this.#place;
    return this.#made ??= littleAgent(url, { user: kind === "deployed" ? () => this.#userToken() : "local" });
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  read = () => this.#state;

  #set(change: Partial<State>) {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }

  /** The person's token for LittleDB. Each message they send gets a new one. */
  #userToken() {
    if (!this.#token || Date.now() > this.#token.until) {
      const value = send<{ token: string }>("POST", "/api/agent-token", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).then(({ token }) => token);
      this.#token = { value, until: Date.now() + 300_000 };
      value.catch(() => { this.#token = undefined; });
    }
    return this.#token.value;
  }

  /**
   * Asks what is new. Nothing tells the page that a trigger made the assistant write, so it asks again
   * from time to time. `back` means the person just came back to the tab.
   */
  async refresh({ back = false } = {}) {
    const [mine, chats, watches] = await Promise.allSettled([ownChats(), everyChat(this.#agent), everyWatch(this.#agent)]);
    if (mine.status === "fulfilled") {
      const seen = { ...mine.value.seen };
      for (const [chat, turns] of Object.entries(this.#state.seen)) seen[chat] = Math.max(turns, seen[chat] ?? 0);
      this.#set({ ...mine.value, seen });
    }
    if (watches.status === "fulfilled") this.#set({ watches: watches.value.triggers, watching: watches.value.enabled });
    if (chats.status !== "fulfilled") return;
    const before = new Map(this.#state.chats.map(chat => [chat.id, chat]));
    this.#set({ chats: chats.value });
    await Promise.allSettled(chats.value.map(chat => this.#catchUp(chat, before.get(chat.id), back)));
    this.#markSeen();
  }

  /** Loads a conversation again when somebody other than this page added to it. */
  async #catchUp({ id, updatedAt, turns }: ChatSummary, before: ChatSummary | undefined, back: boolean) {
    const opened = this.#state.opened[id];
    if (!opened || opened.changed === updatedAt || this.#state.working.includes(id)) return;
    const own = this.#finished.delete(id) && turns <= (before?.turns ?? 0) + 1;
    if (!own) {
      const known = new Set(opened.chat.messages.map(message => message.id));
      const messages = await this.#agent.history(id);
      if (this.#state.working.includes(id)) return;
      opened.chat.messages = messages;
      const watchedLive = this.#looking === id && document.visibilityState === "visible" && !back;
      const first = messages.find(message => message.role === "assistant" && !known.has(message.id));
      if (first && !watchedLive) this.#change(id, { away: first.id });
      void this.#goOn(id);
    }
    this.#change(id, { changed: updatedAt });
  }
  /** Conversations where this page's own turn just ended. */
  #finished = new Set<string>();

  #change(id: string, change: Partial<Opened>) {
    this.#set({ opened: { ...this.#state.opened, [id]: { ...this.#state.opened[id]!, ...change } } });
  }

  /** Loads a conversation the first time it is shown. A new topic has nothing to load. */
  open(id: string) {
    const opening = this.#opening.get(id) ?? this.#load(id);
    this.#opening.set(id, opening);
    opening.catch(() => this.#opening.delete(id));
    return opening;
  }

  async #load(id: string) {
    // The list comes first, so whatever is added after it is noticed.
    if (!this.#state.chats.length) await this.refresh();
    const summary = this.#state.chats.find(chat => chat.id === id);
    const messages = await this.#agent.history(id).catch(error => {
      if (error instanceof LittleAgentError && error.status === 404) return [];
      throw error;
    });
    const news = (summary?.turns ?? 0) - (this.#state.seen[id] ?? 0);
    const answers = messages.filter(({ role }) => role === "assistant");
    const away = news > 0 ? answers.at(-news)?.id ?? answers[0]?.id : undefined;
    const transport = this.#agent.transport({ tools: { add_order_note: (_input, { toolCallId, signal }) => this.#ask(id, toolCallId, signal) } });
    let turns = 0;
    // The person can send a message while the page still asks whether an earlier answer goes on.
    let looking: Promise<unknown> | undefined, sending = false;
    const begins = () => {
      turns = this.#turns(id);
      this.#works(id, true);
    };
    const chat = new Chat<UIMessage>({
      id, messages,
      transport: {
        sendMessages: async options => {
          sending = true;
          begins();
          await looking;
          // So a new role or team counts from the next message.
          this.#token = undefined;
          return transport.sendMessages(options);
        },
        reconnectToStream: async options => {
          // The person asked for nothing here, so a call that fails is not theirs to see.
          const answer = looking = transport.reconnectToStream(options).catch(() => null);
          const stream = await answer;
          if (stream) begins();
          else if (!sending) this.#works(id, false);
          return stream;
        },
      },
      onFinish: ({ isAbort, isError }) => {
        sending = false;
        this.#finished.add(id);
        this.#works(id, false);
        // The new count comes with the list, and the person can be gone before that.
        if (!isAbort && !isError) this.#markSeen(id, turns + 1);
        void this.refresh();
      },
      onError: error => {
        if (error instanceof LittleAgentError && error.status === 409) this.#change(id, { closed: true });
      },
    });
    this.#set({ opened: { ...this.#state.opened, [id]: { chat, changed: summary?.updatedAt, away } } });
    void this.#goOn(id);
  }

  /** Shows the rest of an answer that LittleDB is still writing. The page was closed in the middle of it, or a watch began it. */
  async #goOn(id: string) {
    const { chat } = this.#state.opened[id]!;
    // It looks as if the answer goes on until LittleDB says that it does not.
    if (cutOff(chat.messages)) this.#works(id, true);
    await chat.resumeStream();
  }

  #works(id: string, works: boolean) {
    const others = this.#state.working.filter(each => each !== id);
    this.#set({ working: works ? [...others, id] : others });
  }

  /** Waits until the person answers. When they don't, the assistant hears it from LittleDB and not from here. */
  #ask(chat: string, toolCallId: string, signal?: AbortSignal) {
    return new Promise<object>(resolve => {
      const forget = () => {
        clearTimeout(timer);
        const { [toolCallId]: _, ...questions } = this.#state.questions;
        this.#set({ questions });
      };
      const timer = setTimeout(forget, secondsToAnswer * 1000);
      signal?.addEventListener("abort", forget, { once: true });
      this.#set({ questions: { ...this.#state.questions, [toolCallId]: { chat, answer: answer => { forget(); resolve(answer); } } } });
    });
  }

  /** The person looks at this conversation now, or at none. */
  look(id?: string) {
    if (this.#looking && this.#looking !== id && this.#state.opened[this.#looking]) this.#change(this.#looking, { away: undefined });
    this.#looking = id;
    this.#markSeen();
  }

  #turns(chat?: string) {
    return this.#state.chats.find(({ id }) => id === chat)?.turns ?? 0;
  }

  #markSeen(chat = this.#looking, turns = this.#turns(chat)) {
    if (!chat || chat !== this.#looking || !this.#state.opened[chat] || document.visibilityState !== "visible" || turns <= (this.#state.seen[chat] ?? 0)) return;
    this.#set({ seen: { ...this.#state.seen, [chat]: turns } });
    void send("POST", "/api/chats", { chat, turns }).catch(() => {});
  }

  /** One watch with its last checks. */
  watch = (id: string) => this.#agent.triggers.get(id);

  async changeWatch(id: string, change: "pause" | "resume" | "remove") {
    await this.#agent.triggers[change](id);
    await this.refresh();
  }
}

/** True when the person's last message has no answer, or one that stopped halfway. A finished answer ends with words. */
export function cutOff(messages: UIMessage[]) {
  const asked = messages.findLast(({ role }) => role === "user");
  if (!asked || startedBy(asked)) return false;
  const last = messages.at(-1)!;
  const end = last.parts.findLast(part => part.type === "text" || part.type === "step-start" || isToolUIPart(part));
  return last === asked || end?.type !== "text" || end.state === "streaming";
}

/** What made the assistant write when it was not the person. */
export function startedBy({ metadata }: UIMessage) {
  return (metadata as { littledb?: { startedBy?: { kind: "trigger" | "schedule"; id: string; at?: string } } } | undefined)?.littledb?.startedBy;
}

/** A conversation begun on other team notes can only be read. */
export function isClosed({ main, since, chats, opened }: State, id: string) {
  if (opened[id]?.closed) return true;
  if (id.startsWith("main")) return id !== main.at(-1);
  const begun = chats.find(chat => chat.id === id)?.createdAt;
  return begun !== undefined && Date.parse(begun) < since;
}

/** Something here waits for the person: a message they have not read, or a question. */
export function isNew({ seen, questions }: State, { id, turns }: ChatSummary) {
  return turns > (seen[id] ?? 0) || Object.values(questions).some(({ chat }) => chat === id);
}

async function ownChats() {
  const response = await fetch("/api/chats");
  if (!response.ok) throw new Error(`The app answered ${response.status}.`);
  return await response.json() as Mine;
}

async function everyChat(agent: LittleAgent) {
  const chats: ChatSummary[] = [];
  for (let cursor: string | null | undefined; cursor !== null;) {
    const page = await agent.chats({ cursor, limit: 100 });
    chats.push(...page.chats);
    cursor = page.cursor;
  }
  return chats;
}

async function everyWatch(agent: LittleAgent) {
  const { enabled, triggers, nextCursor } = await agent.triggers.list();
  const all = [...triggers];
  for (let cursor = nextCursor; cursor;) {
    const page = await agent.triggers.list({ cursor });
    all.push(...page.triggers);
    cursor = page.nextCursor;
  }
  return { enabled, triggers: all };
}
