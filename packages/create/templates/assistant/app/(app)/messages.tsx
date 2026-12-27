"use client";

import { useGenerativeChat } from "@little-ui/react/chat";
import type { UIMessage } from "ai";
import { useState, type ReactNode } from "react";
import { AssistantMark } from "@/components/assistant-mark";
import { Reveal } from "@/components/reveal";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { isThinking, type Entry } from "@/lib/entries";
import { interfaces } from "@/lib/interfaces";
import { cn } from "@/lib/utils";
import { Did, Row } from "./entry";
import { Helpers } from "./helpers";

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
  /** Stands above the first message. */
  top?: ReactNode;
  /** Takes what a button in the conversation says for the person. */
  onSend: (text: string) => void;
};

/** Everything that was said and done in a conversation. */
export function Messages({ id, messages, entries, busy, closed, away, top, onSend }: Props) {
  const [shown, setShown] = useState(page);
  // What was there when the page opened is simply there. What comes after it moves in.
  const [before] = useState(() => new Set(entries.map(({ id }) => id)));
  const lastReply = entries.findLast(({ kind }) => kind === "assistant")?.id;
  const lastAsked = entries.findLastIndex(({ kind }) => kind === "you");
  // The one row the page moves to. A mark on older rows makes the scroller jump back to them.
  const anchor = entries.findLast(({ kind }) => kind === "you" || kind === "away")?.id;
  // What the assistant drew. A button in it can write to the assistant for the person.
  const ui = useGenerativeChat({ messages, status: busy ? "streaming" : "ready", sendMessage: ({ text }) => onSend(text) }, interfaces);
  return <MessageScrollerProvider autoScroll defaultScrollPosition={away ? "last-anchor" : "end"}>
    <MessageScroller className="flex-1">
      <MessageScrollerViewport className="scrollbar-gutter-both" onScroll={event => { if (event.currentTarget.scrollTop < 600 && shown < entries.length) setShown(shown + page); }}>
        <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-4 px-4 py-6">
          {shown >= entries.length && top}
          {rowsOf(entries.slice(-shown)).map(([entry, ...more]) => <MessageScrollerItem key={entry.id} messageId={entry.id} scrollAnchor={entry.id === anchor} className="[content-visibility:visible]">
            {entry.kind === "did" ? <Did entries={[entry, ...more]} before={before} />
              : entry.kind === "helper" ? <Helpers entries={[entry, ...more]} before={before} />
                // An answer brings its own words in, one after the other.
                : <div className={cn(!before.has(entry.id) && !(entry.kind === "assistant" && busy) && "arrive")}>
                  <Row entry={entry} chat={id} ui={ui} newest={!busy && entry.id === lastReply} onAsk={closed || busy || entries.indexOf(entry) < lastAsked ? undefined : onSend} />
                </div>}
          </MessageScrollerItem>)}
          {/* It has the space above it inside, so nothing is left of it when it closes. */}
          <MessageScrollerItem messageId="thinking" className="-mt-4">
            <Reveal open={busy && isThinking(entries, messages)}>
              <Marker role="status" className="pt-4"><MarkerIcon className="size-5"><AssistantMark presence="working" className="size-5!" /></MarkerIcon><MarkerContent className="shimmer">Thinking</MarkerContent></Marker>
            </Reveal>
          </MessageScrollerItem>
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton className="rounded-full border-transparent shadow-floating" />
    </MessageScroller>
  </MessageScrollerProvider>;
}

/** Short lines about what the assistant did share a row, and so do the helpers it asked together. */
function rowsOf(entries: Entry[]) {
  const rows: [Entry, ...Entry[]][] = [];
  for (const entry of entries) {
    const row = rows.at(-1);
    if (row?.[0].kind === entry.kind && (entry.kind === "did" || entry.kind === "helper")) row.push(entry);
    else rows.push([entry]);
  }
  return rows;
}
