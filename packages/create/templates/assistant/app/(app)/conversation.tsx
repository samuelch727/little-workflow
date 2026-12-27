"use client";

import { useChat, type Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { BookmarkIcon, EyeIcon, TrendingUpIcon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { cutOff, isClosed } from "@/lib/assistant";
import { assistant as name } from "@/lib/brand";
import { entriesOf, textOf } from "@/lib/entries";
import { chatTitle, newTopic } from "@/lib/topics";
import { cn } from "@/lib/utils";
import { Beside } from "./beside";
import { Composer, toMessage } from "./composer";
import { Messages } from "./messages";
import { NewTopic, TopicName } from "./topic-name";

/** One conversation with the assistant: the main one, or a topic. */
export function Conversation({ id }: { id: string }) {
  const { assistant, state, place } = useAssistant();
  const [failed, setFailed] = useState(false);
  const opened = state.opened[id];
  const title = chatTitle(state, id);
  const current = id === state.main.at(-1);
  const off = place.kind === "none";

  useEffect(() => {
    if (off || failed) return;
    assistant.open(id).then(() => assistant.look(id), () => setFailed(true));
    assistant.look(id);
    return () => assistant.look();
  }, [assistant, id, off, failed]);

  const working = state.working.includes(id);
  const watching = state.watches.some(({ status }) => status === "armed");
  return <div className="flex min-h-0 flex-1">
    <div className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={current ? name : id.startsWith("main") ? title : <TopicName id={id} name={title} />} mark={current ? working ? "working" : watching ? "watching" : "idle" : undefined} />
      {off ? <NotConnected />
        : opened ? <Talk chat={opened.chat} away={opened.away} />
          : failed ? <Problem onAgain={() => setFailed(false)}>The conversation could not be loaded.</Problem>
            : <Loading />}
    </div>
    <Beside chat={id} opened={opened?.chat} />
  </div>;
}

function Talk({ chat, away }: { chat: Chat<UIMessage>; away?: string }) {
  const { assistant, state } = useAssistant();
  const router = useRouter();
  const { messages, sendMessage, regenerate, status, error, setMessages, clearError } = useChat({ chat });
  const { id } = chat;
  const closed = isClosed(state, id);
  const busy = state.working.includes(id);
  const entries = entriesOf(messages, { away, asked: call => call in state.questions, working: busy });
  const last = entries.at(-1);
  const asking = last?.kind === "ask" && last.answer === "waiting";
  // A question that ran out of time says so itself, and offers to ask again.
  const expired = last?.kind === "ask" && last.answer === "none";
  const earlier = id === state.main.at(-1) ? state.main.at(-2) : undefined;

  function send(text: string) {
    if (!text.trim() || busy) return false;
    clearError();
    void sendMessage({ text: text.trim() });
    return true;
  }

  /** The helpers stop with the assistant. */
  function halt() {
    const helpers = entries.flatMap(entry => entry.kind === "helper" && entry.now && state.opened[entry.chat] ? entry.chat : []);
    for (const each of [id, ...helpers]) void assistant.halt(each).catch(() => {});
  }

  // LittleDB took no message here. The words go to the new topic, so nothing is lost.
  const unsent = closed && messages.at(-1)?.role === "user" && status === "error" ? textOf(messages.at(-1)!) : undefined;

  const empty = entries.length === 0 && !busy && !error;
  return <>
    {empty ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {earlier && <Fresh earlier={earlier} className="pt-6" />}
      {id === state.main.at(-1) ? <Hello onSend={text => void send(text)} /> : <NewTopic id={id} toMessage={() => toMessage(messageBox)} />}
    </div> : <Messages id={id} messages={messages} entries={entries} busy={busy} closed={closed} away={away} top={earlier && <Fresh earlier={earlier} />}
      onSend={text => { if (closed) router.push(newTopic(text)); else send(text); }} />}
    <div className="mx-auto grid w-full max-w-3xl shrink-0 gap-2.5 px-4 pb-4">
      {!closed && !busy && !empty && !expired && (error
        ? <Again onAgain={() => void regenerate()} serious>{name} couldn't answer. Your message is still here.</Again>
        : cutOff(messages) && !asking && <Again onAgain={() => void regenerate()}>The answer was cut off.</Again>)}
      <Foot closed={closed} unsent={unsent} busy={busy} onSend={send} onStop={halt} onLeave={() => { if (unsent) setMessages(messages.slice(0, -1)); }} />
    </div>
  </>;
}

type FootProps = { closed: boolean; unsent?: string; busy: boolean; onSend: (text: string) => boolean; onStop: () => void; onLeave: () => void };

/** The message box, or why there is none. What the person types is kept here, so typing does not draw the conversation again. */
function Foot({ closed, unsent, busy, onSend, onStop, onLeave }: FootProps) {
  const { place } = useAssistant();
  const [draft, setDraft] = useDraft();
  if (closed) return <Closed say={unsent ?? draft} onLeave={onLeave} />;
  return <>
    <Composer id={messageBox} to={name} value={draft} onChange={setDraft} busy={busy} onSend={() => { if (onSend(draft)) setDraft(""); }} onStop={onStop} />
    {place.kind === "local" && <p className="text-center text-xs text-muted-foreground">A stand-in model is answering from sample data.</p>}
  </>;
}

const messageBox = "message";

/** What is in the message box. A link such as "Ask Pebble to change it" can start the message. */
function useDraft() {
  const params = useSearchParams();
  const say = params.get("say") ?? "";
  const path = usePathname();
  const router = useRouter();
  const [draft, setDraft] = useState(say);
  useEffect(() => {
    if (!say) return;
    setDraft(say);
    const others = new URLSearchParams(params);
    others.delete("say");
    router.replace(others.size ? `${path}?${others}` : path);
  }, [say, params, path, router]);
  return [draft, setDraft] as const;
}

function Again({ serious, onAgain, children }: { serious?: boolean; onAgain: () => void; children: ReactNode }) {
  return <Alert variant={serious ? "destructive" : "default"} className="min-h-12 items-center">
    <AlertDescription>{children}</AlertDescription>
    <AlertAction className="top-1/2 -translate-y-1/2"><Button size="sm" variant="outline" onClick={onAgain}>{serious ? "Try again" : "Ask again"}</Button></AlertAction>
  </Alert>;
}

/** Stands where the message box was, in a conversation that can only be read. */
function Closed({ say, onLeave }: { say?: string; onLeave: () => void }) {
  const router = useRouter();
  return <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-muted/50 py-2.5 pr-2.5 pl-4 text-sm">
    <p className="text-muted-foreground">Your team's notes changed, so you can only read this one.</p>
    <Button size="sm" onClick={() => { onLeave(); router.push(newTopic(say)); }}>New topic</Button>
  </div>;
}

/** The first line of a main conversation that is not the person's first. */
function Fresh({ earlier, className }: { earlier: string; className?: string }) {
  return <p className={cn("px-4 text-center text-sm text-balance text-muted-foreground", className)}>
    Your team's notes changed, so this is a new conversation. <Link href={`/t/${earlier}`} className="text-foreground underline underline-offset-4">Read the one before</Link>
  </p>;
}

const starters = [
  { icon: TrendingUpIcon, text: "How did we sell this week?" },
  { icon: UsersIcon, text: "Get me ready for Monday's meeting." },
  { icon: EyeIcon, text: "Tell me when any bike drops below 5 in stock." },
  { icon: BookmarkIcon, text: "Remember that I like short answers." },
];

function Hello({ onSend }: { onSend: (text: string) => void }) {
  const { me } = useAssistant();
  return <Empty>
    <EmptyHeader>
      <EmptyMedia className="enter"><AssistantMark presence="watching" className="size-20" /></EmptyMedia>
      <EmptyTitle className="enter text-2xl [--i:1]">Hi {me.name.split(" ")[0]}, I'm {name}</EmptyTitle>
      <EmptyDescription className="enter text-base [--i:2]">Ask me something, or ask me to keep an eye on it.</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {starters.map(({ icon: Icon, text }, index) => <div key={text} className="enter" style={{ "--i": index + 3 } as CSSProperties}>
        <Button variant="secondary" className="h-auto min-h-11 gap-2.5 rounded-full px-4 py-2 text-left text-[15px] whitespace-normal active:scale-98" onClick={() => onSend(text)}><Icon className="text-muted-foreground" />{text}</Button>
      </div>)}
    </EmptyContent>
  </Empty>;
}

function Loading() {
  return <div role="status" aria-label="Loading" className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-5 px-4 pb-24">
    <Skeleton className="h-10 w-1/2 self-end rounded-2xl rounded-br-md" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-3/5" />
  </div>;
}

function Problem({ onAgain, children }: { onAgain: () => void; children: ReactNode }) {
  return <Empty><EmptyHeader><EmptyDescription className="text-base">{children}</EmptyDescription></EmptyHeader><EmptyContent><Button variant="outline" onClick={onAgain}>Try again</Button></EmptyContent></Empty>;
}

/** Only a developer sees this: the app runs on its own, with no assistant beside it and none in LittleDB. */
function NotConnected() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">{name} isn't connected yet</EmptyTitle>
      <EmptyDescription className="text-base">Put it on LittleDB, then add its address and secret to <code className="font-mono text-sm text-foreground">.env.local</code>. The README has the steps.</EmptyDescription>
    </EmptyHeader>
    <EmptyContent className="max-w-md">
      <pre className="w-full overflow-x-auto rounded-lg border bg-muted/50 p-4 text-left font-mono text-sm leading-relaxed">{`npx littledb login
npx littledb deploy agents/assistant
npx littledb url assistant
npx littledb user-secret assistant`}</pre>
    </EmptyContent>
  </Empty>;
}
