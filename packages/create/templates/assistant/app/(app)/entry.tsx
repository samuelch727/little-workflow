"use client";

import { BookmarkIcon, CheckIcon, ChevronRightIcon, EyeIcon, PenLineIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useAssistant } from "@/components/assistant";
import { Markdown } from "@/components/markdown";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Message, MessageContent, MessageHeader } from "@/components/ui/message";
import { timeWords, whenWords } from "@/lib/dates";
import type { Entry } from "@/lib/entries";
import { send, useWork } from "@/lib/send";
import { Rate } from "./rate";

const did = { read: CheckIcon, remembered: BookmarkIcon, changed: PenLineIcon, declined: XIcon };

/** One thing in the conversation. `onAsk` is missing where the person can only read, and once they went on to something else. */
export function Row({ entry, chat, newest, onAsk }: { entry: Entry; chat: string; newest: boolean; onAsk?: (text: string) => void }) {
  const { state, place } = useAssistant();
  switch (entry.kind) {
    case "away": return <Marker variant="separator" className="text-foreground">
      <MarkerContent className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full bg-signal" />While you were away</MarkerContent>
    </Marker>;
    case "you": return <Message align="end"><MessageContent><Bubble align="end" variant="muted"><BubbleContent className="text-base whitespace-pre-wrap md:text-sm">{entry.text}</BubbleContent></Bubble></MessageContent></Message>;
    case "assistant": {
      const { from, text, message } = entry;
      const watch = from && state.watches.find(({ id }) => id === from.id);
      return <Message><MessageContent>
        {from && <MessageHeader className="gap-2 px-0 font-normal">
          <EyeIcon className="size-4 shrink-0" /><span className="truncate">{watch?.description ?? from.title ?? "Something you asked for"}</span>
          {from.at && <time dateTime={from.at} className="shrink-0">{timeWords(from.at)}</time>}
        </MessageHeader>}
        <Markdown>{text}</Markdown>
        {place.feedback && message.parts.findLast(part => part.type === "text")?.text === text && <Rate message={message.id} chat={chat} newest={newest} />}
      </MessageContent></Message>;
    }
    case "did": {
      const Icon = did[entry.what];
      return <Marker><MarkerIcon><Icon /></MarkerIcon><MarkerContent>
        {entry.what === "remembered" ? <Link href="/memory" className="rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50">{entry.text}</Link> : entry.text}
      </MarkerContent></Marker>;
    }
    case "watch": return <Item variant="outline" className="max-w-md hover:bg-muted" render={<Link href="/watching" />}>
      <ItemMedia variant="icon"><EyeIcon /></ItemMedia>
      <ItemContent><ItemTitle>{entry.title}</ItemTitle><ItemDescription>{whenWords(entry.when)}</ItemDescription></ItemContent>
      <ItemActions><ChevronRightIcon className="size-4 text-muted-foreground" /></ItemActions>
    </Item>;
    case "ask": return <Ask order={entry.order} note={entry.note} onAnswer={state.questions[entry.call]!.answer} />;
    case "expired": return <div className="flex max-w-md flex-wrap items-center gap-2">
      <Marker className="w-auto"><MarkerIcon><XIcon /></MarkerIcon><MarkerContent>No answer in time, so {entry.order} has no note</MarkerContent></Marker>
      {onAsk && <Button size="sm" variant="outline" onClick={() => onAsk(`Add a note to order ${entry.order}: ${entry.note}`)}>Ask me again</Button>}
    </div>;
  }
}

/**
 * The assistant asks before it changes anything, and the card shows exactly what will be written. Nothing is
 * written before Allow. Then the app writes it, not the assistant.
 */
function Ask({ order, note, onAnswer }: { order: string; note: string; onAnswer: (answer: object) => void }) {
  const { busy, error, run } = useWork();
  return <Card size="sm" className="max-w-md" role="group" aria-label={`Add a note to order ${order}?`}>
    <CardHeader><CardTitle>Add a note to order {order}?</CardTitle></CardHeader>
    <CardContent className="grid gap-2">
      <blockquote className="border-l-2 pl-3 text-muted-foreground">{note}</blockquote>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </CardContent>
    <CardFooter className="gap-2">
      <Button size="lg" disabled={busy} className="max-md:h-11 max-md:flex-1" onClick={() => void run(async () => onAnswer(await send("POST", "/api/order-notes", { order, note })))}>Allow</Button>
      <Button size="lg" variant="ghost" disabled={busy} className="max-md:h-11 max-md:flex-1" onClick={() => onAnswer({ saved: false })}>Don't</Button>
    </CardFooter>
  </Card>;
}
