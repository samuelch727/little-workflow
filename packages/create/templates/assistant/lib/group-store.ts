import { addInterfaces } from "@little-ui/ai-sdk/client";
import type { UIMessage } from "ai";
import { catalog, pageActions } from "../agents/assistant/interfaces.ts";
import type { LiveEvent } from "./group-live.ts";
import type { GroupMessage, MessagePage } from "./group-messages.ts";
import type { Group, GroupForm } from "./groups.ts";
import { line, thisPage } from "./line.ts";
import { send } from "./send.ts";
import { isVisible } from "./visible.ts";

/** An answer, as a message of the AI SDK and with what the assistant drew. `before` has the ones whose drawings it changes. */
export type GroupAnswer = Extract<GroupMessage, { kind: "answer" }> & { message: UIMessage; before: UIMessage[] };
export type Shown = Extract<GroupMessage, { kind: "person" }> | GroupAnswer;
/** What this person wrote a moment ago, until the app has it. */
export type Sending = { key: number; text: string; about?: GroupMessage["about"] };

export type OpenGroup = {
  messages: Shown[];
  /** There are older ones. */
  more: boolean;
  sending: Sending[];
  /** The first message that somebody wrote while this person was not here. */
  fresh?: number;
};

export type GroupsState = {
  groups: Group[];
  opened: Record<string, OpenGroup>;
  /** False while the app doesn't answer, so nothing new comes in. */
  connected: boolean;
};

/**
 * Everything the pages know about group chats, in one place that lives as long as the tab. Components read it with
 * `useGroups`. The app sends what is new through one request that stays open, `app/api/groups/live`.
 */
export class Groups {
  #state: GroupsState;
  #me: string;
  #listeners = new Set<() => void>();
  #opening = new Map<string, Promise<void>>();
  /** The group on the screen. */
  #looking?: string;
  /** The person was not here a moment ago, so what they find is new. */
  #came = false;

  constructor(groups: Group[], me: string) {
    this.#state = { groups, opened: {}, connected: true };
    this.#me = me;
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  read = () => this.#state;

  #set(change: Partial<GroupsState>) {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }
  #change(id: string, change: Partial<OpenGroup>) {
    this.#set({ opened: { ...this.#state.opened, [id]: { ...this.#state.opened[id]!, ...change } } });
  }

  /** Hears what happens in the groups until `signal` ends it, and asks again when the app went away. */
  async follow(signal: AbortSignal) {
    for (let wait = 500; !signal.aborted; wait = Math.min(wait * 2, 30_000)) {
      try {
        const response = await fetch(`/api/groups/live?page=${thisPage}`, { signal });
        if (response.status === 401) return;
        if (!response.ok || !response.body) throw new Error(`The app answered ${response.status}.`);
        for await (const event of eventsOf(response.body)) {
          wait = 500;
          this.#hear(event);
        }
      } catch {
        if (!signal.aborted) this.#set({ connected: false });
      }
      line.lost();
      if (signal.aborted) return;
      this.#missed = true;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }

  #hear(event: LiveEvent) {
    if (event.kind === "document") return line.hear(event);
    if (event.kind === "message") return this.#put(event.group, event.message);
    const seen = new Map(this.#state.groups.map(({ id, seen }) => [id, seen]));
    const still = new Set(event.groups.map(({ id }) => id));
    const again = !this.#state.connected || this.#gone, missed = again || this.#missed;
    this.#gone = this.#missed = false;
    this.#set({
      connected: true,
      groups: event.groups.map(group => ({ ...group, seen: Math.max(group.seen, seen.get(group.id) ?? 0) })),
      opened: Object.fromEntries(Object.entries(this.#state.opened).filter(([id]) => still.has(id))),
    });
    // What was written while nobody listened.
    if (again) this.#came = true;
    if (missed) for (const id of Object.keys(this.#state.opened)) void this.#load(id).catch(() => {});
    line.open();
  }
  /** Nobody listened for a while, because the person looked at another tab. */
  #gone = false;
  pause() { this.#gone = true; }
  /** The stream ended, also when the app closed it in good order, and somebody can write before the next one begins. */
  #missed = false;

  /** Loads a group the first time it is shown. */
  open(id: string) {
    const opening = this.#opening.get(id) ?? this.#load(id);
    this.#opening.set(id, opening);
    opening.catch(() => this.#opening.delete(id));
    return opening;
  }

  async #load(id: string) {
    // What comes in until the app answers can be newer than its answer.
    const load = { id, heard: new Map<number, GroupMessage>() };
    this.#loads.add(load);
    const { messages: answer, more } = await get<MessagePage>(`/api/groups/${id}`).finally(() => this.#loads.delete(load));
    const since = [...load.heard.values()].filter(({ id }) => id >= (answer[0]?.id ?? 0));
    const messages = [...answer.filter(({ id }) => !load.heard.has(id)), ...since].sort((a, b) => a.id - b.id);
    const before = this.#state.opened[id];
    const first = messages[0]?.id ?? 0;
    const known = before?.messages.filter(message => message.id < first) ?? [];
    // With a gap between them, the older ones are loaded again when the person scrolls there.
    const older = known.length && (known.at(-1)!.id < (before?.messages.at(-1)?.id ?? 0) || !more) ? known : [];
    this.#set({ opened: { ...this.#state.opened, [id]: {
      messages: drawn(messages, older), more: older.length ? before!.more : more, sending: before?.sending ?? [], fresh: before?.fresh,
    } } });
    this.#markRead();
  }

  #loads = new Set<{ id: string; heard: Map<number, GroupMessage> }>();

  /** Adds the messages before the ones that are here. */
  older(id: string) {
    const going = this.#going.get(id) ?? this.#older(id).finally(() => this.#going.delete(id));
    this.#going.set(id, going);
    return going;
  }
  #going = new Map<string, Promise<void>>();
  async #older(id: string) {
    const { messages: here } = this.#state.opened[id]!;
    const { messages, more } = await get<MessagePage>(`/api/groups/${id}?before=${here[0]!.id}`);
    this.#change(id, { messages: [...drawn(messages, []), ...this.#state.opened[id]!.messages], more });
  }

  #group = (id: string) => this.#state.groups.find(each => each.id === id);

  /** A message is new, or there is more in it now. */
  #put(id: string, message: GroupMessage) {
    const mine = message.kind === "person" && message.person?.id === this.#me;
    if (!mine && !(message.kind === "answer" && message.state === "answering")) {
      this.#set({ groups: this.#state.groups.map(group => group.id === id ? { ...group, last: Math.max(group.last, message.id) } : group) });
    }
    for (const load of this.#loads) if (load.id === id) load.heard.set(message.id, message);
    const opened = this.#state.opened[id];
    if (!opened) return;
    const before = opened.messages.filter(each => each.id < message.id);
    const after = opened.messages.filter(each => each.id > message.id);
    const sent = mine ? opened.sending.findIndex(({ text }) => text === message.text) : -1;
    this.#change(id, { messages: [...drawn([message], before), ...after], sending: opened.sending.filter((_, at) => at !== sent) });
    this.#markRead();
  }

  /** Makes a group chat, and has it before the app tells everyone in it. */
  async make(form: GroupForm) {
    const group = await send<Group>("POST", "/api/groups", form);
    this.#set({
      groups: [group, ...this.#state.groups.filter(({ id }) => id !== group.id)],
      opened: { ...this.#state.opened, [group.id]: { messages: [], more: false, sending: [] } },
    });
    return group.id;
  }

  /** Writes into a group. It stands there at once. */
  async say(id: string, text: string, about?: GroupMessage["about"]) {
    const sending: Sending = { key: Math.random(), text, about };
    this.#change(id, { sending: [...this.#state.opened[id]!.sending, sending] });
    try {
      const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
      const { message } = await send<{ message: GroupMessage }>("POST", `/api/groups/${id}`, { text, replyTo: about?.id, timeZone });
      // It may have come the other way already, with more after it.
      if (!this.#state.opened[id]?.messages.some(each => each.id === message.id)) this.#put(id, message);
    } finally {
      const opened = this.#state.opened[id];
      if (opened) this.#change(id, { sending: opened.sending.filter(each => each !== sending) });
    }
  }

  stop = (id: string, message: number) => send("POST", `/api/groups/${id}`, { stop: message });
  /** Tells LittleDB that the person takes back what an assistant remembered. They ask the assistant to forget it themselves. */
  undo = (id: string, message: number) => send("POST", `/api/groups/${id}`, { undo: message });
  decide = (id: string, message: number, call: string, allow: boolean) => send("POST", `/api/groups/${id}`, { message, call, allow });

  /** The person looks at this group now, or at none. */
  look(id?: string) {
    if (this.#looking && this.#state.opened[this.#looking]) this.#change(this.#looking, { fresh: undefined });
    this.#looking = id;
    this.#came = true;
    this.#markRead();
  }

  /** Something is there that the person has not read, and it is not on the screen. */
  isNew = ({ id, last, seen }: Group) => last > seen && id !== this.#looking;

  /** Up to the first answer that is still being written. */
  #markRead() {
    const id = this.#looking, group = id && this.#group(id), opened = id && this.#state.opened[id];
    if (!group || !opened || !isVisible()) return;
    if (this.#came) this.#change(id, { fresh: opened.messages.find(message => message.id > group.seen && !(message.kind === "person" && message.person?.id === this.#me))?.id });
    this.#came = false;
    const unfinished = opened.messages.findIndex(message => message.kind === "answer" && message.state === "answering");
    const read = opened.messages.at(unfinished < 0 ? -1 : unfinished - 1)?.id ?? 0;
    if (unfinished === 0 || read <= group.seen) return;
    this.#set({ groups: this.#state.groups.map(each => each.id === id ? { ...each, seen: read } : each) });
    void send("POST", `/api/groups/${id}`, { read }).catch(() => {});
  }
}

/** The messages with what the assistants drew. A change to a drawing needs what the same assistant wrote `before`. */
function drawn(messages: GroupMessage[], before: Shown[]) {
  const all = [...before];
  for (const message of messages) {
    if (message.kind === "person") {
      all.push(message);
      continue;
    }
    const earlier = all.flatMap(each => each.kind === "answer" && each.assistant?.id === message.assistant?.id ? each.message : []);
    const now = addInterfaces([...earlier, { id: String(message.id), role: "assistant", parts: message.parts }], { catalog, pageActions }).at(-1)!;
    const names = drawnIn(now);
    all.push({ ...message, message: now, before: names.length ? earlier.filter(each => drawnIn(each).some(name => names.includes(name))) : [] });
  }
  return all;
}

const drawnIn = ({ parts }: UIMessage) => parts.flatMap(part => part.type === "data-little-ui" ? (part.data as { uiId: string }).uiId : []);

async function get<Answer>(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`The app answered ${response.status}.`);
  return await response.json() as Answer;
}

/** Reads events as they come. Each is one line of JSON, and an empty line follows it. */
async function* eventsOf(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const text = new TextDecoder();
  try {
    for (let rest = ""; ;) {
      const { value, done } = await reader.read();
      if (done) return;
      const events = (rest + text.decode(value, { stream: true })).split("\n\n");
      rest = events.pop()!;
      for (const event of events) if (event.startsWith("data: ")) yield JSON.parse(event.slice(6)) as LiveEvent;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
