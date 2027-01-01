"use client";

import { useGenerativeChat } from "@little-ui/react/chat";
import { CircleSlashIcon, ReplyIcon, SquareIcon } from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";
import { startOf } from "@/agents/assistant/shared";
import { AppName, useAppTags } from "@/components/app-tags";
import { useAssistant, Whose } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { useGroups } from "@/components/groups";
import { Markdown } from "@/components/markdown";
import { firstName, PersonAvatar } from "@/components/person";
import { Button } from "@/components/ui/button";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { useMessageScroller } from "@/components/ui/message-scroller";
import { timeWords } from "@/lib/dates";
import { entriesOf } from "@/lib/entries";
import type { GroupMessage } from "@/lib/group-messages";
import type { GroupAnswer, Sending, Shown } from "@/lib/group-store";
import type { Group } from "@/lib/groups";
import { interfaces } from "@/lib/interfaces";
import { piecesOf } from "@/lib/tags";
import { cn } from "@/lib/utils";
import { Ask, Did, Taught } from "./entry";
import { Interface } from "./interface";
import { rowsOf } from "./messages";
import { Todos } from "./todos";

type Props = {
  group: Group;
  message: Shown;
  /** The one above it. */
  previous?: Shown;
  /** A line stands between them, such as the one for a new day. */
  apart?: boolean;
  last: boolean;
  /** It came while the person was looking. */
  live: boolean;
  /** What an answer that failed was asked. */
  question?: string;
  /** Who the assistant answers before this one. */
  first?: { id: string; name: string };
  onReply: (message: Shown) => void;
  onSay: (text: string) => void;
};

/** One message in a group chat. */
export const Line = memo(function Line({ group, message, previous, apart, last, live, question, first, onReply, onSay }: Props) {
  const { me } = useAssistant();
  if (message.kind === "answer") return <Answer group={group} message={message} last={last} live={live} question={question} first={first} onReply={onReply} onSay={onSay}
    // It stands under its question most of the time.
    about={previous?.id === message.about?.id || previous?.about?.id === message.about?.id ? undefined : message.about} />;
  const { person, text, at, about } = message;
  const goesOn = !apart && previous?.kind === "person" && previous.person?.id === person?.id && !about && Date.parse(at) - Date.parse(previous.at) < 5 * 60_000 && timeWords(at) >= timeWords(previous.at);
  return <Said group={group} person={person} at={at} text={text} about={about} goesOn={goesOn} live={live && person?.id !== me.id}
    action={<Button variant="ghost" size="icon-sm" aria-label="Reply" title="Reply" className="max-md:size-9" onClick={() => onReply(message)}><ReplyIcon /></Button>} />;
});

/** What this person wrote a moment ago. The app doesn't have it yet. */
export function OnItsWay({ group, message: { text, about } }: { group: Group; message: Sending }) {
  const { me } = useAssistant();
  return <Said group={group} person={me} text={text} about={about} live />;
}

/** What this person calls the people in a group. */
export function useNames(group: Group) {
  const { me } = useAssistant();
  const all = group.people.map(({ name }) => name);
  return (person?: { id: string; name: string }) => person ? person.id === me.id ? "You" : firstName(person.name, all) : "Somebody who was removed";
}

/** The buttons of a message. With a mouse they show on the message under it. */
const actions = "transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/line:opacity-100 pointer-fine:has-focus-visible:opacity-100 text-muted-foreground";

type SaidProps = {
  group: Group; person?: { id: string; name: string }; text: string; at?: string; about?: GroupMessage["about"];
  /** The same person wrote the one above it a moment before. */
  goesOn?: boolean;
  live: boolean; action?: ReactNode;
};

function Said({ group, person, text, at, about, goesOn, live, action }: SaidProps) {
  const nameOf = useNames(group);
  const apps = useAppTags({ group: group.id }, text.includes("@"));
  return <div className={cn("group/line relative flex gap-2.5", goesOn && "-mt-3", live && "arrive")}>
    {goesOn ? <span className="w-8 shrink-0" /> : <PersonAvatar name={person?.name ?? "?"} />}
    <div className="min-w-0 flex-1">
      {!goesOn && <div className="flex h-5 items-center gap-2">
        <p className="truncate text-sm font-medium">{nameOf(person)}</p>
        {at && <time dateTime={at} className="text-xs text-muted-foreground">{timeWords(at)}</time>}
      </div>}
      {about && <Quote group={group} about={about} />}
      <p className={cn("text-base leading-relaxed wrap-anywhere whitespace-pre-wrap md:text-[15px] md:leading-6", goesOn && "max-md:pr-9", !at && "opacity-60")}>
        {piecesOf(text, [...group.assistants, ...apps]).map(({ text, tag, href }, index) => tag && "stone" in tag ? <span key={index} data-stone={tag.stone} className="rounded bg-assistant-soft px-1 font-medium text-assistant">{text}</span>
          : tag ? <AppName key={index}>{text}</AppName> : href ? <a key={index} href={href} target="_blank" rel="noreferrer" className="underline underline-offset-3">{text}</a> : text)}
      </p>
    </div>
    <div className={cn("absolute right-0", goesOn ? "-top-1 max-md:-top-1.5" : "-top-1.5 max-md:-top-2", actions)}>{action}</div>
  </div>;
}

/** The message that this one is about. A click goes there. */
export function Quote({ group, about: { id, who, person, text } }: { group: Group; about: NonNullable<GroupMessage["about"]> }) {
  const { store } = useGroups();
  const { scrollToMessage } = useMessageScroller();
  const nameOf = useNames(group);
  async function show() {
    const opened = () => store.read().opened[group.id];
    const isHere = () => opened()?.messages.some(message => message.id === id);
    const near = isHere();
    while (opened()?.more && !isHere()) await store.older(group.id);
    await new Promise(requestAnimationFrame);
    scrollToMessage(String(id), { align: "center", behavior: near ? "smooth" : "auto" });
    document.getElementById(lineId(id))?.animate({ backgroundColor: ["color-mix(in srgb, var(--signal) 16%, transparent)", "color-mix(in srgb, var(--signal) 16%, transparent)", "transparent"] }, 1800);
  }
  return <button type="button" onClick={() => void show().catch(() => {})} className="my-1 flex max-w-full items-center gap-1.5 rounded-md bg-muted/60 py-1 pr-2.5 pl-2 text-left text-[13px] text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
    <ReplyIcon aria-label="Reply to" className="size-3.5 shrink-0" /><span className="shrink-0 font-medium text-foreground">{person ? nameOf({ id: person, name: who }) : who}</span><span className="truncate">{text}</span>
  </button>;
}

/** A message's place on the page. */
export const lineId = (message: number) => `message-${message}`;

type AnswerProps = Omit<Props, "message" | "previous" | "apart"> & { message: GroupAnswer; about?: GroupMessage["about"] };

/** What an assistant says in a group. Everyone there sees it grow. */
function Answer({ group, message, about, last, live, question, first, onReply, onSay }: AnswerProps) {
  const { store } = useGroups();
  const { me } = useAssistant();
  const nameOf = useNames(group);
  const { id, at, state, asker, assistant, message: answer, before } = message;
  const who = assistant ?? { id: "", name: "An assistant that was deleted", stone: 0 };
  const inside = group.assistants.find(each => each.id === assistant?.id);
  const answering = state === "answering";
  const chat = `${startOf(who.id)}group`;
  const entries = entriesOf([answer], { chat, asked: () => answering, working: answering && !first });
  const [there] = useState(() => new Set(entries.map(({ id }) => id)));
  const messages = useMemo(() => [...before, answer], [before, answer]);
  const tell = (text: string) => onSay(`@${who.name} ${text}`);
  // A button in what the assistant drew can write to it for the person who clicks. Everyone sees that, too.
  const ui = useGenerativeChat({ messages, status: answering ? "streaming" : "ready", sendMessage: ({ text }) => tell(text) }, interfaces);
  return <Whose who={who} className={cn("group/line relative flex gap-2.5", live && "arrive")}>
    <AssistantMark stone={who.stone} presence={answering && !first ? "working" : "idle"} className="size-8" />
    <div className="grid min-w-0 flex-1 grid-cols-1 gap-2">
      <div className="flex h-5 items-center gap-2">
        <p className="truncate text-sm font-medium">{who.name}</p>
        <span className="shrink-0 rounded bg-assistant-soft px-1.5 py-0.5 text-[10px] font-medium text-assistant">Assistant</span>
        <time dateTime={at} className="text-xs text-muted-foreground">{timeWords(at)}</time>
        <div className={cn("ml-auto", !answering && actions)}>
          {answering ? <Button variant="ghost" size="sm" className="text-muted-foreground max-md:h-9" onClick={() => void store.stop(group.id, id).catch(() => {})}><SquareIcon className="size-2.5! fill-current" />Stop</Button>
            : inside && state === "done" && <Button variant="ghost" size="icon-sm" aria-label={`Reply to ${who.name}`} title="Reply" className="max-md:size-9" onClick={() => onReply(message)}><ReplyIcon /></Button>}
        </div>
      </div>
      {about && <Quote group={group} about={about} />}
      {rowsOf(entries).map(([entry, ...more]) => {
        switch (entry.kind) {
          case "assistant": return <Markdown key={entry.id} writing={entry.writing}>{entry.text}</Markdown>;
          case "did": case "thought": return <Did key={entry.id} entries={[entry, ...more]} before={there} group={group.id} />;
          case "todos": return <Todos key={entry.id} entry={entry} still={there.has(entry.id)} />;
          case "view": return <Interface key={entry.id} entry={entry} ui={ui} chat={chat} />;
          case "ask": return <Ask key={entry.id} entry={entry} who={nameOf(asker)} onDecide={asker?.id === me.id ? allow => store.decide(group.id, id, entry.call, allow) : undefined} />;
          case "taught": return <Taught key={entry.id} text={entry.text}>
            {last && inside?.update && !answering && <Button size="sm" variant="ghost" onClick={() => { void store.undo(group.id, id).catch(() => {}); tell(`Undo this memory: ${entry.text}`); }}>Undo</Button>}
          </Taught>;
          default: return null;
        }
      })}
      {answering && first && <p className="text-sm text-muted-foreground">Answering {first.id === me.id ? "you" : nameOf(first)} first</p>}
      {(state === "stopped" || state === "failed") && <Marker>
        <MarkerIcon><CircleSlashIcon /></MarkerIcon><MarkerContent>{state === "stopped" ? "Stopped" : `${who.name} couldn't answer.`}</MarkerContent>
        {state === "failed" && inside && question && <Button size="sm" variant="outline" onClick={() => onSay(question)}>Ask again</Button>}
      </Marker>}
    </div>
  </Whose>;
}
