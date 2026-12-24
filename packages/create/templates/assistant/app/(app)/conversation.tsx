"use client";

import { useChat, type Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { ArrowUpIcon, BookmarkIcon, EyeIcon, SquareIcon, TrendingUpIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Skeleton } from "@/components/ui/skeleton";
import { cutOff, isClosed } from "@/lib/assistant";
import { assistant as name } from "@/lib/brand";
import { doingNow, entriesOf, textOf } from "@/lib/entries";
import { chatTitle, newTopic } from "@/lib/topics";
import { cn } from "@/lib/utils";
import { Row } from "./entry";

/** One conversation with the assistant: the main one, or a topic. */
export function Conversation({ id }: { id: string }) {
  const { assistant, state, place } = useAssistant();
  const [failed, setFailed] = useState(false);
  const opened = state.opened[id];
  const summary = state.chats.find(chat => chat.id === id);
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
  return <>
    <PageHeader title={current ? name : summary ? chatTitle(summary) : "New topic"} mark={current ? working ? "working" : watching ? "watching" : "idle" : undefined} />
    {off ? <NotConnected />
      : opened ? <Talk chat={opened.chat} away={opened.away} />
        : failed ? <Problem onAgain={() => setFailed(false)}>The conversation could not be loaded.</Problem>
          : <Loading />}
  </>;
}

/** How many entries are drawn at first, and how many more each time the person scrolls to the top. */
const page = 60;

function Talk({ chat, away }: { chat: Chat<UIMessage>; away?: string }) {
  const { state } = useAssistant();
  const { messages, sendMessage, regenerate, stop, status, error, setMessages, clearError } = useChat({ chat });
  const [shown, setShown] = useState(page);
  const { id } = chat;
  const closed = isClosed(state, id);
  const busy = state.working.includes(id);
  const entries = entriesOf(messages, { away, asked: call => call in state.questions });
  const asking = entries.some(({ kind }) => kind === "ask");
  const doing = busy && !asking ? doingNow(messages) : undefined;
  const lastReply = entries.findLast(({ kind }) => kind === "assistant")?.id;
  // A question that ran out of time says so itself, and offers to ask again.
  const expired = entries.at(-1)?.kind === "expired";
  const lastAsked = entries.findLastIndex(({ kind }) => kind === "you");
  // The one row the page moves to. A mark on older rows makes the scroller jump back to them.
  const anchor = entries.findLast(({ kind }) => kind === "you" || kind === "away")?.id;
  const earlier = id === state.main.at(-1) ? state.main.at(-2) : undefined;

  function send(text: string) {
    if (!text.trim() || busy) return false;
    clearError();
    void sendMessage({ text: text.trim() });
    return true;
  }

  // LittleDB took no message here. The words go to the new topic, so nothing is lost.
  const unsent = closed && messages.at(-1)?.role === "user" && status === "error" ? textOf(messages.at(-1)!) : undefined;

  const empty = entries.length === 0 && !busy && !error;
  return <>
    {empty ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {earlier && <Fresh earlier={earlier} className="pt-6" />}
      {id === state.main.at(-1) && <Hello onSend={text => void send(text)} />}
    </div> : <MessageScrollerProvider autoScroll defaultScrollPosition={away ? "last-anchor" : "end"}>
      <MessageScroller className="flex-1">
        <MessageScrollerViewport className="scrollbar-gutter-both" onScroll={event => { if (event.currentTarget.scrollTop < 600 && shown < entries.length) setShown(shown + page); }}>
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-5 px-4 py-6">
            {earlier && shown >= entries.length && <Fresh earlier={earlier} />}
            {entries.slice(-shown).map(entry => <MessageScrollerItem key={entry.id} messageId={entry.id} scrollAnchor={entry.id === anchor} className="[content-visibility:visible]">
              <Row entry={entry} chat={id} newest={!busy && entry.id === lastReply} onAsk={closed || busy || entries.indexOf(entry) < lastAsked ? undefined : text => void send(text)} />
            </MessageScrollerItem>)}
            {doing && <MessageScrollerItem messageId="doing">
              <Marker role="status"><MarkerIcon className="size-5"><AssistantMark presence="working" className="size-5!" /></MarkerIcon><MarkerContent className="shimmer">{doing}</MarkerContent></Marker>
            </MessageScrollerItem>}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>}
    <div className="mx-auto grid w-full max-w-3xl shrink-0 gap-2.5 px-4 pb-4">
      {!closed && !busy && !empty && !expired && (error
        ? <Again onAgain={() => void regenerate()} serious>{name} couldn't answer. Your message is still here.</Again>
        : cutOff(messages) && !asking && <Again onAgain={() => void regenerate()}>The answer was cut off.</Again>)}
      <Foot closed={closed} unsent={unsent} busy={busy} onSend={send} onStop={() => void stop()} onLeave={() => { if (unsent) setMessages(messages.slice(0, -1)); }} />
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
    <Composer value={draft} onChange={setDraft} busy={busy} onSend={() => { if (onSend(draft)) setDraft(""); }} onStop={onStop} />
    {place.kind === "local" && <p className="text-center text-xs text-muted-foreground">A stand-in model is answering from sample data.</p>}
  </>;
}

/** What is in the message box. A link such as "Ask Pebble to change it" can start the message. */
function useDraft() {
  const say = useSearchParams().get("say") ?? "";
  const path = usePathname();
  const router = useRouter();
  const [draft, setDraft] = useState(say);
  useEffect(() => {
    if (!say) return;
    setDraft(say);
    router.replace(path);
  }, [say, path, router]);
  return [draft, setDraft] as const;
}

function Composer({ value, busy, onChange, onSend, onStop }: { value: string; busy: boolean; onChange: (value: string) => void; onSend: () => void; onStop: () => void }) {
  return <form onSubmit={event => { event.preventDefault(); onSend(); }}>
    <InputGroup>
      <InputGroupTextarea aria-label={`Message ${name}`} placeholder={`Message ${name}`} rows={1} className="max-h-48 min-h-12 py-3.5" value={value}
        // The cursor goes behind a message that was started for the person.
        ref={box => { if (box && box.value && document.activeElement === document.body) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); } }}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); onSend(); } }} />
      <InputGroupAddon align="inline-end" className="self-end pb-2">
        {busy
          ? <InputGroupButton type="button" variant="default" size="icon-sm" aria-label="Stop" onClick={onStop}><SquareIcon className="size-3 fill-current" /></InputGroupButton>
          : <InputGroupButton type="submit" variant="default" size="icon-sm" aria-label="Send"><ArrowUpIcon /></InputGroupButton>}
      </InputGroupAddon>
    </InputGroup>
  </form>;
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
  { icon: EyeIcon, text: "Tell me when any bike drops below 5 in stock." },
  { icon: BookmarkIcon, text: "Remember that I like short answers." },
];

function Hello({ onSend }: { onSend: (text: string) => void }) {
  const { me } = useAssistant();
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark presence="watching" className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Hi {me.name.split(" ")[0]}, I'm {name}</EmptyTitle>
      <EmptyDescription className="text-base">Ask me something, or ask me to keep an eye on it.</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {starters.map(({ icon: Icon, text }) => <Button key={text} variant="outline" className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" onClick={() => onSend(text)}><Icon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}

function Loading() {
  return <div role="status" aria-label="Loading" className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-5 px-4 pb-24">
    <Skeleton className="h-10 w-1/2 self-end" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-3/5" />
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
