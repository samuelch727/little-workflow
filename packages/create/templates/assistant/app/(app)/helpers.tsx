"use client";

import { useChat, type Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { CheckIcon, ChevronRightIcon, CircleSlashIcon, SquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { closeBeside, showBeside, SidePanel, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cutOff, isClosed } from "@/lib/assistant";
import { entriesOf, helperName, type Entry } from "@/lib/entries";
import { cn } from "@/lib/utils";
import { Again } from "./again";
import { Composer } from "./composer";
import { Messages } from "./messages";

type HelperEntry = Extract<Entry, { kind: "helper" }>;

/** The helpers that work at the same time. Each line opens the conversation the assistant has with that helper. */
export function Helpers({ entries, before }: { entries: Entry[]; before: Set<string> }) {
  const { assistant } = useAssistant();
  const helpers = entries as (HelperEntry & { id: string })[];
  const atWork = helpers.filter(({ now, beside }) => now && beside);
  return <div className={cn("grid max-w-xl gap-1.5", !before.has(entries[0]!.id) && "arrive")}>
    <ul aria-label="Helpers" className="divide-y overflow-hidden rounded-xl bg-card shadow-raised">
      {helpers.map(entry => <Helper key={entry.id} entry={entry} />)}
    </ul>
    {atWork.length > 0 && <div className="flex items-center justify-between gap-3 pl-3.5 text-[13px] text-muted-foreground">
      You can go on writing meanwhile.
      <Button variant="ghost" size="sm" className="text-muted-foreground max-md:h-9" onClick={() => atWork.forEach(({ chat }) => assistant.stop(chat))}><SquareIcon className="size-2.5! fill-current" />Stop</Button>
    </div>}
  </div>;
}

function Helper({ entry: { chat: id, task, name, answer, now, beside: alone } }: { entry: HelperEntry }) {
  const { assistant, state } = useAssistant();
  const { stone } = useWho();
  const beside = useBeside();
  const open = beside?.kind === "helper" && beside.id === id;
  const opened = now ? state.opened[id] : undefined;
  useEffect(() => {
    // The assistant on this page reads those that it has to bring the results of.
    if (!now || alone) return;
    const gone = new AbortController();
    assistant.follow(id, task, gone.signal).catch(() => {});
    return () => gone.abort();
  }, [assistant, id, task, now, alone]);
  return <li>
    <button type="button" aria-expanded={open} onClick={() => open ? closeBeside() : showBeside("helper", id)}
      className={cn("flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-sm outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:bg-muted", open && "bg-muted/60")}>
      <span className="swap size-5 shrink-0 place-items-center">
        <AssistantMark stone={stone} presence="working" data-off={!now || undefined} className="size-5!" />
        <CheckIcon data-off={now || !answer || undefined} className="size-4 text-assistant" />
        <CircleSlashIcon data-off={now || answer ? true : undefined} className="size-4 text-muted-foreground" />
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate font-medium">{name}</span>
        <span className="truncate text-[13px] text-muted-foreground">{opened ? <Doing chat={opened.chat} /> : now ? "Starting" : answer ? firstLine(answer) : "Stopped"}</span>
      </span>
      <ChevronRightIcon className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-180")} />
    </button>
  </li>;
}

/** What a helper does now, in a few words. */
function Doing({ chat }: { chat: Chat<UIMessage> }) {
  const { messages } = useChat({ chat });
  const last = entriesOf(messages, { asked: () => false, working: true }).at(-1);
  const words = last?.kind === "did" ? last.text : last?.kind === "assistant" ? "Writing its answer" : "Thinking";
  return <span key={words} className="arrive inline-block">{words}</span>;
}

/** The first words of an answer, without the marks of Markdown. */
const firstLine = (text: string) => text.replace(/\*\*|__|`|^#+ |^[-*] /gmu, "").split("\n").find(line => line.trim());

/** One helper's conversation, beside the one it helps in. `from` is that one. The person can tell the helper something else at any time. */
export function HelperPanel({ id, from }: { id: string; from?: Chat<UIMessage> }) {
  const { assistant, state } = useAssistant();
  const [failed, setFailed] = useState(false);
  const opened = state.opened[id];
  useEffect(() => { assistant.open(id).catch(() => setFailed(true)); }, [assistant, id]);
  if (from && opened) return <Talk chat={opened.chat} from={from} />;
  return <SidePanel title="Helper">
    {failed ? <p className="p-6 text-muted-foreground">This conversation could not be loaded.</p>
      : <div role="status" aria-label="Loading" className="grid gap-5 p-6"><Skeleton className="h-16" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-3/5" /></div>}
  </SidePanel>;
}

function Talk({ chat, from }: { chat: Chat<UIMessage>; from: Chat<UIMessage> }) {
  const { assistant, state } = useAssistant();
  const { name } = useWho();
  const { messages, error, regenerate } = useChat({ chat });
  const { messages: asking } = useChat({ chat: from });
  const [draft, setDraft] = useState("");
  const { id } = chat;
  const title = helperName(asking, id) ?? "Helper";
  const busy = state.working.includes(id);
  const closed = isClosed(state, id);
  const entries = entriesOf(messages, { chat: id, asked: call => state.questions[call]?.asks ?? call in state.questions, working: busy, held: state.held[id] });
  const tell = (text: string) => { if (!closed && text.trim()) void assistant.tell(id, text.trim()).catch(() => {}); };
  const note = busy ? "Working" : error ? "It couldn't answer" : cutOff(messages) ? "Stopped" : `Its answer is with ${name}`;
  return <SidePanel title={title} note={note} footer={!closed && <div className="grid gap-2.5">
    {error && !busy && <Again onAgain={() => void regenerate()} serious>{title} couldn't answer. Your message is still here.</Again>}
    <Composer id="helper-message" to={title} value={draft} busy={busy}
      onChange={setDraft} onSend={() => { tell(draft); setDraft(""); }} onStop={() => setDraft(assistant.stop(id)?.text ?? "")} />
  </div>}>
    <div className="flex h-full flex-col"><Messages id={id} messages={messages} entries={entries} busy={busy} closed={closed} onSend={tell} /></div>
  </SidePanel>;
}
