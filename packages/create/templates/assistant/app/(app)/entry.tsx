"use client";

import type { GenerativeChat } from "@little-ui/react/chat";
import { BookmarkIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, CircleSlashIcon, ClockIcon, CodeIcon, EyeIcon, LayoutGridIcon, LoaderIcon, PenLineIcon, PlayIcon, UsersIcon, WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { Fragment, useState, type ReactNode } from "react";
import { Code } from "@/components/abilities";
import { Tagged, useAppTags } from "@/components/app-tags";
import { Changes } from "@/components/changes";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Markdown } from "@/components/markdown";
import { firstName, PersonAvatar } from "@/components/person";
import { PointedAt } from "@/components/pointing/pointing";
import { showBeside } from "@/components/side-panel";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message, MessageContent, MessageFooter, MessageHeader } from "@/components/ui/message";
import { timeWords, whenWords } from "@/lib/dates";
import type { Entry } from "@/lib/entries";
import type { Note } from "@/lib/notes";
import { pointedIn } from "@/lib/pointed";
import { logAction, send, useWork } from "@/lib/send";
import { traceOf } from "@/lib/trace";
import { cn } from "@/lib/utils";
import { workflowPage } from "@/lib/workflows";
import { AppCard, AppForm, ShareApp, SignInCard } from "./built-app";
import { ConnectCard } from "./connect";
import { DocumentCard } from "./document-panel";
import { SentDocuments, SentFiles } from "./files";
import { InputCard } from "./input-card";
import { Interface, PageCard } from "./interface";
import { Offer } from "./offer";
import { Rate } from "./rate";
import { ThoughtLabel, ThoughtText } from "./thought";

const did = { read: CheckIcon, remembered: BookmarkIcon, changed: PenLineIcon, ran: WorkflowIcon, failed: CircleAlertIcon };
type DidEntry = Extract<Entry, { kind: "did" }>;

/**
 * What the assistant did, as small labels in one row, and what it thought meanwhile. `before` are the ones that were
 * there when the page opened. `mark` stands beside the word while it thinks. `group` is the group chat that it is in.
 */
export function Did({ entries, before, mark, group }: { entries: Entry[]; before: Set<string>; mark?: ReactNode; group?: string }) {
  const { place } = useAssistant();
  const assistant = useWho().shared?.id;
  const apps = useAppTags({ assistant, group }, entries.some(entry => entry.kind === "did" && entry.app !== undefined));
  const [open, setOpen] = useState(false);
  const thought = entries.find(entry => entry.kind === "thought");
  const label = "flex min-h-7 max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-[13px] leading-5 arrive";
  return <div><div className="flex flex-wrap gap-1.5">
    {entries.map(entry => {
      if (entry.kind === "thought") return <ThoughtLabel key={entry.id} thought={entry} open={open} onOpen={setOpen} mark={mark} className={cn("arrive", before.has(entry.id) && "animate-none!")} />;
      const { id, what, now, workflow, app } = entry as DidEntry;
      const name = apps.find(({ server }) => server === app)?.name;
      const text = name ? `${now ? "Using" : "Used"} ${name}` : (entry as DidEntry).text;
      const Icon = did[what];
      const content = <>
        <span className="swap *:size-3.5"><LoaderIcon data-off={!now || undefined} className="animate-spin text-assistant" /><Icon data-off={now || undefined} /></span>
        <span title={text} className="line-clamp-2 wrap-anywhere">{text}</span>
      </>;
      const still = before.has(id) && "animate-none!";
      const quiet = "bg-muted/50 text-muted-foreground inset-ring inset-ring-border";
      const href = what === "remembered" ? "/memory" : workflow && place.kind === "deployed" ? workflowPage(workflow) : undefined;
      return href
        ? <Link key={id} href={href} className={cn(label, what === "remembered" ? "bg-assistant-soft text-assistant" : quiet, "outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50", still)}>{content}</Link>
        : <span key={id} className={cn(label, quiet, still)}>{content}</span>;
    })}
  </div>{thought && <ThoughtText thought={thought} open={open} />}</div>;
}

type RowProps = {
  entry: Entry;
  chat: string;
  /** What draws the interfaces of this conversation. */
  ui: GenerativeChat;
  newest: boolean;
  /** Nobody went on to something else after it. */
  current: boolean;
  /** Missing where the person can only read, and once they went on to something else. */
  onAsk?: (text: string) => void;
};

/** One thing in the conversation. */
export function Row({ entry, chat, ui, newest, current, onAsk }: RowProps) {
  const { assistant, state, place } = useAssistant();
  const { name, stone, shared } = useWho();
  switch (entry.kind) {
    case "away": return <Marker variant="separator" className="text-foreground">
      <MarkerContent className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full bg-signal" />While you were away</MarkerContent>
    </Marker>;
    case "you": return <Message align="end"><MessageContent>
      {entry.files && <SentFiles chat={chat} files={entry.files} />}
      {entry.documents && <SentDocuments documents={entry.documents} />}
      {pointedIn(entry.text).map(({ part, words }, index) => <Fragment key={index}>
        {part && <PointedAt part={part} />}
        {words && <Bubble align="end" variant="muted"><BubbleContent className="rounded-2xl rounded-br-md px-3.5 text-base whitespace-pre-wrap md:text-[15px]"><Tagged text={words} assistant={shared?.id} /></BubbleContent></Bubble>}
      </Fragment>)}
      {entry.waits && <MessageFooter className="arrive gap-1 px-0 font-normal"><ClockIcon className="size-3.5" />Up next<Button size="xs" variant="ghost" onClick={() => assistant.hurry(chat)}>Send now</Button></MessageFooter>}
    </MessageContent></Message>;
    case "task": return <Message><MessageContent>
      <MessageHeader className="gap-2 px-0 font-normal"><AssistantMark stone={stone} className="size-4!" />{name} asked</MessageHeader>
      <p className="rounded-xl bg-assistant-soft/60 px-3.5 py-2.5 text-[15px] whitespace-pre-wrap">{entry.text}</p>
      {entry.files && <SentFiles chat={chat} files={entry.files} start />}
    </MessageContent></Message>;
    case "assistant": {
      const { from, text, writing, message } = entry;
      const watch = from && state.watches.find(({ id }) => id === from.id);
      return <Message><MessageContent>
        {from && <MessageHeader className="gap-2 px-0 font-normal">
          {from.page ? <><LayoutGridIcon className="size-4 shrink-0" /><Link href={`/pages/${from.id}`} className="truncate hover:underline">{from.title}</Link></>
            : <><EyeIcon className="size-4 shrink-0" /><span className="truncate">{watch?.description ?? from.title ?? "Something you asked for"}</span></>}
          {from.at && <time dateTime={from.at} className="shrink-0">{timeWords(from.at)}</time>}
        </MessageHeader>}
        <Markdown writing={writing}>{text}</Markdown>
        {place.feedback && message.parts.findLast(part => part.type === "text")?.text === text && <Rate message={message.id} trace={traceOf(message)} chat={chat} newest={newest} />}
      </MessageContent></Message>;
    }
    case "news": return <News notes={entry.notes} />;
    case "taught": {
      const { text, reply } = entry;
      const change = (action: string, ask: string) => {
        if (place.feedback) logAction(action, reply, chat);
        onAsk?.(`${ask}: ${text}`);
      };
      return <Taught text={text}>
        {onAsk && <>
          <Button size="sm" variant="ghost" onClick={() => change("Kept a shared memory only for themselves", "Keep this only for me")}>Only for me</Button>
          <Button size="sm" variant="ghost" onClick={() => change("Undid a saved memory", "Undo this memory")}>Undo</Button>
        </>}
      </Taught>;
    }
    case "view": return <Interface entry={entry} ui={ui} chat={chat} />;
    case "page": return <PageCard entry={entry} />;
    case "document": return <DocumentCard entry={entry} />;
    case "function": return <Collapsible>
      <CollapsibleTrigger className="group/row flex h-7 max-w-full items-center gap-1.5 rounded-md bg-muted/50 px-2 text-[13px] text-muted-foreground inset-ring inset-ring-border outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
        <CodeIcon className="size-3.5 shrink-0" /><span className="truncate">Wrote the function “{entry.title}”</span><ChevronDownIcon className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/row:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2"><Code>{entry.code}</Code></CollapsibleContent>
    </Collapsible>;
    case "watch": return <Item className="max-w-md rounded-xl bg-card shadow-raised hover:bg-muted/50" render={<Link href="/watching" />}>
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant"><EyeIcon className="size-4" /></ItemMedia>
      <ItemContent><ItemTitle>{entry.title}</ItemTitle><ItemDescription>{whenWords(entry.when, entry.once)}</ItemDescription></ItemContent>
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
    case "offer": return <Offer entry={entry} onAsk={onAsk} />;
    case "step": return <Marker className="justify-end"><CheckIcon className="size-3.5!" /><MarkerContent>{entry.text}</MarkerContent></Marker>;
    case "input": return <InputCard id={entry.input} title={entry.title} chat={chat} current={current} />;
    case "app": return <AppCard id={entry.app} title={entry.title} />;
    case "app-sign-in": return <SignInCard id={entry.app} title={entry.title} chat={chat} current={current} />;
    case "app-form": return <AppForm id={entry.app} title={entry.title} chat={chat} current={current} />;
    case "app-share": return <ShareApp id={entry.app} title={entry.title} chat={chat} current={current} />;
    case "connect": return <ConnectCard app={entry.app} title={entry.title} chat={chat} onAsk={onAsk} />;
    case "ask": {
      const { call, tool, input } = entry, question = state.questions[call];
      // What goes to an app that somebody built, the page sends itself once it is allowed.
      return <Ask entry={entry} onDecide={async allow => question?.answer(question.asks ? { allow } : allow ? await send("POST", "/api/allow", { tool, input }) : { saved: false })} onAsk={onAsk} />;
    }
    case "change": {
      const { call, change, did, answer } = entry, question = state.questions[call], shown = did ?? question?.would;
      return <Ask entry={{ title: change.what, text: "", answer }} onDecide={async allow => question?.answer(allow ? await question.allow!() : { saved: false })} onAsk={onAsk}>
        {shown && <Changes changes={shown.changes} most={3} />}
        <Collapsible>
          <CollapsibleTrigger className="group/row flex items-center gap-1 rounded-sm text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">Statements<ChevronDownIcon className="size-3.5 transition-transform duration-150 group-data-panel-open/row:rotate-180" /></CollapsibleTrigger>
          <CollapsibleContent className="pt-2"><Code>{change.statements.join(";\n\n")}</Code></CollapsibleContent>
        </Collapsible>
      </Ask>;
    }
    // Several of these share a row, in `Did` and in `Helpers`. A list has a component of its own.
    case "did": case "thought": case "helper": case "todos": return null;
  }
}

const few = 3;

/** What others taught a shared assistant since the person was here. */
export function News({ notes }: { notes: Note[] }) {
  const { id, name } = useWho();
  return <div className="arrive grid max-w-md gap-3 rounded-xl p-3.5 inset-ring inset-ring-signal/30">
    <p className="flex items-center gap-2 text-sm font-medium"><span className="size-2 rounded-full bg-signal" />New since you were here</p>
    {notes.slice(0, few).map(({ id, line, by }) => <div key={id} className="grid gap-1 text-[15px]">
      <p>{line}</p>
      {by && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><PersonAvatar name={by} className="size-4 *:text-[7px]" />{firstName(by)} taught {name} this</p>}
    </div>)}
    {notes.length > few && <Button size="sm" variant="outline" className="justify-self-start" onClick={() => showBeside("about", id)}>{notes.length - few} more</Button>}
  </div>;
}

/** What a shared assistant remembered for everyone who has it. `children` are buttons under it. */
export function Taught({ text, children }: { text: string; children?: ReactNode }) {
  const { name } = useWho();
  return <div className="grid justify-items-start gap-1">
    <div className="grid max-w-md gap-0.5 rounded-xl bg-assistant-soft px-3.5 py-2.5 text-[15px]">
      <p className="flex items-center gap-1.5 text-[13px] font-medium text-assistant"><UsersIcon className="size-3.5" />Remembered for everyone in {name}</p>
      {text.split("\n").map(line => <p key={line}>{line}</p>)}
    </div>
    {children && <div className="flex gap-1 text-muted-foreground">{children}</div>}
  </div>;
}

const answers = (who: string, app: boolean) => ({
  waiting: { word: `Waiting for ${who === "You" ? "you" : who}`, icon: ClockIcon },
  saving: { word: app ? "Sending" : "Saving", icon: LoaderIcon },
  allowed: { word: `${who} allowed it`, icon: CheckIcon },
  declined: { word: `${who} said no, so nothing was ${app ? "sent" : "written"}`, icon: CircleSlashIcon },
  none: { word: app ? "No answer in time" : "No answer in time, so nothing was written", icon: CircleSlashIcon },
});

type AskProps = {
  entry: Pick<Extract<Entry, { kind: "ask" }>, "title" | "text" | "answer"> & Partial<Pick<Extract<Entry, { kind: "ask" }>, "rows" | "tool">>;
  /** Who can allow it. */
  who?: string;
  /** Missing for everyone else. */
  onDecide?: (allow: boolean) => Promise<unknown>;
  onAsk?: (text: string) => void;
  /** What will change, when a text can't say it. */
  children?: ReactNode;
};

/**
 * The assistant asks before it changes anything, and the card shows exactly what will be written. Nothing is
 * written before Allow. Then the app writes it, not the assistant. The answer takes the place of the buttons.
 */
export function Ask({ entry: { title, text, rows, tool, answer }, who = "You", onDecide, onAsk, children }: AskProps) {
  const { busy, error, run } = useWork();
  const waiting = answer === "waiting", mine = waiting && !!onDecide;
  const { word, icon: Icon } = answers(who, tool === "call_app" || tool === "build_app")[answer];
  const decide = (allow: boolean) => void run(async () => { await onDecide?.(allow); });
  return <div role="group" aria-label={`${title}?`}
    className={cn("max-w-md overflow-hidden rounded-xl bg-card text-sm transition-shadow duration-200", waiting ? "shadow-[0_0_0_1.5px_var(--waiting-line)]" : "shadow-raised")}>
    <div className="grid gap-2 p-3.5">
      <div className="flex items-center justify-between gap-3">
        <p className="font-medium">{title}</p>
        {mine && <span className="shrink-0 rounded-full bg-waiting-soft px-2 py-0.5 text-xs font-medium text-waiting">{word}</span>}
      </div>
      {children ?? (rows ? rows.length > 0 && <dl className="grid max-h-80 grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-4 gap-y-1 overflow-y-auto border-l-2 pl-3">{rows.map(([name, value]) => <div key={name} className="contents"><dt className="wrap-anywhere text-muted-foreground">{name.replaceAll("_", " ")}</dt><dd className="wrap-anywhere whitespace-pre-wrap">{value}</dd></div>)}</dl>
        : <blockquote className="border-l-2 pl-3 whitespace-pre-wrap text-muted-foreground">{text}</blockquote>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
    <div className="swap items-center border-t bg-muted/40 px-2.5 py-2">
      {onDecide && <div data-off={!mine || undefined} inert={!mine} className="flex justify-end gap-2 max-md:*:h-11 max-md:*:flex-1">
        <Button variant="ghost" disabled={busy} onClick={() => decide(false)}>Don't</Button>
        <Button disabled={busy} onClick={() => decide(true)}><CheckIcon />Allow</Button>
      </div>}
      <div data-off={mine || undefined} className={cn("flex min-h-7 items-center gap-2 px-1 text-[13px]", waiting ? "font-medium text-waiting" : "text-muted-foreground")}>
        <Icon className={cn("size-3.5 shrink-0", answer === "allowed" && "text-foreground", answer === "saving" && "animate-spin text-assistant")} />{!mine && word}
        {answer === "none" && onAsk && <Button size="sm" variant="outline" className="ml-auto" onClick={() => onAsk([title, rows ? rows.map(([name, value]) => `${name.replaceAll("_", " ")} ${value}`).join(", ") : text].filter(Boolean).join(": "))}>Ask me again</Button>}
      </div>
    </div>
  </div>;
}
