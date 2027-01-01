"use client";

import { useGenerativeChat } from "@little-ui/react/chat";
import type { UIMessage } from "ai";
import { useState } from "react";
import { useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import type { Entry } from "@/lib/entries";
import { interfaces } from "@/lib/interfaces";
import { cn } from "@/lib/utils";
import { Did, Row } from "./entry";
import { Helpers } from "./helpers";
import { Todos } from "./todos";

/** How many entries are drawn at first, and how many more each time the person scrolls to the top. */
const page = 60;

type Props = {
  /** The conversation. */
  id: string;
  messages: UIMessage[];
  entries: Entry[];
  busy: boolean;
  /** The person can only read here. */
  closed: boolean;
  /** The first message that came while the person was not looking. */
  away?: string;
  /** Takes what a button in the conversation says for the person. */
  onSend: (text: string) => void;
};

/** Everything that was said and done in a conversation. */
export function Messages({ id, messages, entries, busy, closed, away, onSend }: Props) {
  const { stone } = useWho();
  const [shown, setShown] = useState(page);
  // What was there when the page opened is simply there. What comes after it moves in.
  const [before] = useState(() => new Set(entries.map(({ id }) => id)));
  const lastReply = entries.findLast(({ kind }) => kind === "assistant")?.id;
  const lastAsked = entries.findLastIndex(({ kind }) => kind === "you" || kind === "step");
  // The one row the page moves to. A mark on older rows makes the scroller jump back to them.
  const anchor = entries.findLast(entry => entry.kind === "you" && !entry.waits || entry.kind === "away")?.id;
  // What the assistant drew. A button in it can write to the assistant for the person.
  const ui = useGenerativeChat({ messages, status: busy ? "streaming" : "ready", sendMessage: ({ text }) => onSend(text) }, interfaces);
  return <MessageScrollerProvider autoScroll defaultScrollPosition={away ? "last-anchor" : "end"}>
    <MessageScroller className="flex-1">
      <MessageScrollerViewport className="scrollbar-gutter-both" onScroll={event => { if (event.currentTarget.scrollTop < 600 && shown < entries.length) setShown(shown + page); }}>
        <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-4 px-4 py-6">
          {rowsOf(entries.slice(-shown)).map(([entry, ...more]) => <MessageScrollerItem key={entry.id} messageId={entry.id} scrollAnchor={entry.id === anchor} className="[content-visibility:visible]">
            {entry.kind === "did" || entry.kind === "thought" ? <Did entries={[entry, ...more]} before={before} mark={<AssistantMark stone={stone} presence="working" className="size-5!" />} />
              : entry.kind === "helper" ? <Helpers entries={[entry, ...more]} before={before} />
              : entry.kind === "todos" ? <Todos entry={entry} still={before.has(entry.id)} />
                // An answer brings its own words in, one after the other.
                : <div className={cn(!before.has(entry.id) && !(entry.kind === "assistant" && busy) && "arrive")}>
                  <Row entry={entry} chat={id} ui={ui} newest={!busy && entry.id === lastReply} current={!closed && entries.indexOf(entry) > lastAsked} onAsk={closed || busy || entries.indexOf(entry) < lastAsked ? undefined : onSend} />
                </div>}
          </MessageScrollerItem>)}
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton className="rounded-full border-transparent shadow-floating" />
    </MessageScroller>
  </MessageScrollerProvider>;
}

/** Short lines about what the assistant did and thought share a row, and so do the helpers it asked together. */
export function rowsOf(entries: Entry[]) {
  const rows: [Entry, ...Entry[]][] = [];
  const work = ({ kind }: Entry) => kind === "did" || kind === "thought";
  for (const entry of entries) {
    const row = rows.at(-1);
    if (row && (work(row[0]) && work(entry) || row[0].kind === "helper" && entry.kind === "helper")) row.push(entry);
    else rows.push([entry]);
  }
  return rows;
}
