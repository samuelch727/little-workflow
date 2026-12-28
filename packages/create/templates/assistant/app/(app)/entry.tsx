"use client";

import type { GenerativeChat } from "@little-ui/react/chat";
import { BookmarkIcon, CheckIcon, ChevronRightIcon, CircleSlashIcon, ClockIcon, EyeIcon, LoaderIcon, PenLineIcon, PlayIcon, WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Markdown } from "@/components/markdown";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message, MessageContent, MessageHeader } from "@/components/ui/message";
import { assistant as name } from "@/lib/brand";
import { timeWords, whenWords } from "@/lib/dates";
import type { Entry } from "@/lib/entries";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";
import { workflowPage } from "@/lib/workflows";
import { Interface, PageCard } from "./interface";
import { Rate } from "./rate";

const did = { read: CheckIcon, remembered: BookmarkIcon, changed: PenLineIcon, ran: WorkflowIcon };
type DidEntry = Extract<Entry, { kind: "did" }>;

/** What the assistant did, as small labels in one row. `before` are the ones that were there when the page opened. */
export function Did({ entries, before }: { entries: Entry[]; before: Set<string> }) {
  const { place } = useAssistant();
  const label = "flex h-7 max-w-full items-center gap-1.5 rounded-md px-2 text-[13px] arrive";
  return <div className="flex flex-wrap gap-1.5">
    {entries.map(entry => {
      const { id, what, text, now, workflow } = entry as DidEntry;
      const Icon = did[what];
      const content = <>
        <span className="swap *:size-3.5"><LoaderIcon data-off={!now || undefined} className="animate-spin text-assistant" /><Icon data-off={now || undefined} /></span>
        <span className="truncate">{text}</span>
      </>;
      const still = before.has(id) && "animate-none!";
      const quiet = "bg-muted/50 text-muted-foreground inset-ring inset-ring-border";
      const href = what === "remembered" ? "/memory" : workflow && place.kind === "deployed" ? workflowPage(workflow) : undefined;
      return href
        ? <Link key={id} href={href} className={cn(label, what === "remembered" ? "bg-assistant-soft text-assistant" : quiet, "outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50", still)}>{content}</Link>
        : <span key={id} className={cn(label, quiet, still)}>{content}</span>;
    })}
  </div>;
}

type RowProps = {
  entry: Entry;
  chat: string;
  /** What draws the interfaces of this conversation. */
  ui: GenerativeChat;
  newest: boolean;
  /** Missing where the person can only read, and once they went on to something else. */
  onAsk?: (text: string) => void;
};

/** One thing in the conversation. */
export function Row({ entry, chat, ui, newest, onAsk }: RowProps) {
  const { state, place } = useAssistant();
  switch (entry.kind) {
    case "away": return <Marker variant="separator" className="text-foreground">
      <MarkerContent className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full bg-signal" />While you were away</MarkerContent>
    </Marker>;
    case "you": return <Message align="end"><MessageContent><Bubble align="end" variant="muted"><BubbleContent className="rounded-2xl rounded-br-md px-3.5 text-base whitespace-pre-wrap md:text-[15px]">{entry.text}</BubbleContent></Bubble></MessageContent></Message>;
    case "task": return <Message><MessageContent>
      <MessageHeader className="gap-2 px-0 font-normal"><AssistantMark className="size-4!" />{name} asked</MessageHeader>
      <p className="rounded-xl bg-assistant-soft/60 px-3.5 py-2.5 text-[15px] whitespace-pre-wrap">{entry.text}</p>
    </MessageContent></Message>;
    case "assistant": {
      const { from, text, writing, message } = entry;
      const watch = from && state.watches.find(({ id }) => id === from.id);
      return <Message><MessageContent>
        {from && <MessageHeader className="gap-2 px-0 font-normal">
          <EyeIcon className="size-4 shrink-0" /><span className="truncate">{watch?.description ?? from.title ?? "Something you asked for"}</span>
          {from.at && <time dateTime={from.at} className="shrink-0">{timeWords(from.at)}</time>}
        </MessageHeader>}
        <Markdown writing={writing}>{text}</Markdown>
        {place.feedback && message.parts.findLast(part => part.type === "text")?.text === text && <Rate message={message.id} chat={chat} newest={newest} />}
      </MessageContent></Message>;
    }
    case "view": return <Interface entry={entry} ui={ui} chat={chat} />;
    case "page": return <PageCard entry={entry} />;
    case "watch": return <Item className="max-w-md rounded-xl bg-card shadow-raised hover:bg-muted/50" render={<Link href="/watching" />}>
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant"><EyeIcon className="size-4" /></ItemMedia>
      <ItemContent><ItemTitle>{entry.title}</ItemTitle><ItemDescription>{whenWords(entry.when)}</ItemDescription></ItemContent>
      <ItemActions><ChevronRightIcon className="size-4 text-muted-foreground" /></ItemActions>
    </Item>;
    case "workflow": return <Item className={cn("relative max-w-md rounded-xl bg-card shadow-raised", place.kind === "deployed" && "hover:bg-muted/50")}>
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant"><WorkflowIcon className="size-4" /></ItemMedia>
      <ItemContent>
        <ItemTitle>{place.kind === "deployed" ? <Link href={workflowPage(entry.name)} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/50">{entry.title}</Link> : entry.title}</ItemTitle>
        <ItemDescription>{entry.text}</ItemDescription>
      </ItemContent>
      {onAsk && <ItemActions className="relative"><Button size="sm" variant="outline" onClick={() => onAsk(`Run my workflow "${entry.title}"`)}><PlayIcon />Run</Button></ItemActions>}
    </Item>;
    case "ask": return <Ask entry={entry} onAnswer={answer => state.questions[entry.call]?.answer(answer)} onAsk={onAsk} />;
    // Several of these share a row, in `Did` and in `Helpers`.
    case "did": case "helper": return null;
  }
}

const answers = {
  waiting: { word: "Waiting for you", icon: ClockIcon },
  saving: { word: "Saving", icon: LoaderIcon },
  allowed: { word: "You allowed it", icon: CheckIcon },
  declined: { word: "You said no, so nothing was written", icon: CircleSlashIcon },
  none: { word: "No answer in time, so nothing was written", icon: CircleSlashIcon },
};

/**
 * The assistant asks before it changes anything, and the card shows exactly what will be written. Nothing is
 * written before Allow. Then the app writes it, not the assistant. The answer takes the place of the buttons.
 */
function Ask({ entry: { order, note, answer }, onAnswer, onAsk }: { entry: Extract<Entry, { kind: "ask" }>; onAnswer: (answer: object) => void; onAsk?: (text: string) => void }) {
  const { busy, error, run } = useWork();
  const waiting = answer === "waiting";
  const { word, icon: Icon } = answers[answer];
  return <div role="group" aria-label={`Add a note to order ${order}?`}
    className={cn("max-w-md overflow-hidden rounded-xl bg-card text-sm transition-shadow duration-200", waiting ? "shadow-[0_0_0_1.5px_var(--waiting-line)]" : "shadow-raised")}>
    <div className="grid gap-2 p-3.5">
      <div className="flex items-center justify-between gap-3">
        <p className="font-medium">Add a note to order {order}</p>
        {waiting && <span className="shrink-0 rounded-full bg-waiting-soft px-2 py-0.5 text-xs font-medium text-waiting">{word}</span>}
      </div>
      <blockquote className="border-l-2 pl-3 whitespace-pre-wrap text-muted-foreground">{note}</blockquote>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
    <div className="swap items-center border-t bg-muted/40 px-2.5 py-2">
      <div data-off={!waiting || undefined} inert={!waiting} className="flex justify-end gap-2 max-md:*:h-11 max-md:*:flex-1">
        <Button variant="ghost" disabled={busy} onClick={() => onAnswer({ saved: false })}>Don't</Button>
        <Button disabled={busy} onClick={() => void run(async () => onAnswer(await send("POST", "/api/order-notes", { order, note })))}><CheckIcon />Allow</Button>
      </div>
      <div data-off={waiting || undefined} className="flex items-center gap-2 px-1 text-[13px] text-muted-foreground">
        <Icon className={cn("size-3.5 shrink-0", answer === "allowed" && "text-foreground", answer === "saving" && "animate-spin text-assistant")} />{!waiting && word}
        {answer === "none" && onAsk && <Button size="sm" variant="outline" className="ml-auto" onClick={() => onAsk(`Add a note to order ${order}: ${note}`)}>Ask me again</Button>}
      </div>
    </div>
  </div>;
}
