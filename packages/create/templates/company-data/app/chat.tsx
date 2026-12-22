"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { ArrowUpIcon } from "lucide-react";
import { useState } from "react";
import { Streamdown } from "streamdown";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message, MessageContent } from "@/components/ui/message";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Chart } from "./chart";
import { chartTiles } from "./chart-tiles";
import { Feedback } from "./feedback";

const transport = new DefaultChatTransport({
  api: "/api/chat",
  prepareSendMessagesRequest: ({ id, messages }) => ({
    body: { id, messages: messages.map(({ id, role, parts }) => ({ id, role,
      parts: parts.filter(part => part.type === "text").map(({ type, text }) => ({ type, text })) })) },
  }),
});

export function Chat({ chatId, name, suggestions, offline }: { chatId: string; name: string; suggestions: string[]; offline: boolean }) {
  // The page makes a new id on every render. Keep the first one for this chat.
  const [id] = useState(chatId);
  const { messages, sendMessage, status, error } = useChat({ id, transport });
  const [input, setInput] = useState("");
  const waiting = status === "submitted" || (status === "streaming" && messages.at(-1)?.parts.at(-1)?.type !== "text");

  function send(text: string) {
    if (!text.trim() || status === "submitted" || status === "streaming") return;
    void sendMessage({ text });
    setInput("");
  }

  const composer = <form onSubmit={event => { event.preventDefault(); send(input); }}>
    <InputGroup>
      <InputGroupTextarea
        aria-label="Question" placeholder="Ask about people or sales" rows={1} className="min-h-11 py-3" value={input}
        onChange={event => setInput(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(input); }
        }}
      />
      <InputGroupAddon align="inline-end" className="self-end">
        <InputGroupButton type="submit" variant="default" size="icon-sm" aria-label="Send"><ArrowUpIcon /></InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  </form>;
  const note = offline && <p className="text-center text-xs text-muted-foreground">A stand-in model is answering from sample data.</p>;

  if (messages.length === 0) return <main className="m-auto grid w-full max-w-2xl gap-4 p-4">
    <h2 className="text-center text-2xl font-medium tracking-tight">What do you want to know, {name}?</h2>
    {composer}
    <div className="flex flex-wrap justify-center gap-2">
      {suggestions.map(text =>
        <Button key={text} variant="outline" className="h-auto rounded-full py-1.5 whitespace-normal" onClick={() => send(text)}>{text}</Button>)}
    </div>
    {note}
  </main>;

  return <main className="flex min-h-0 flex-1 flex-col">
    <MessageScrollerProvider autoScroll>
      <MessageScroller className="flex-1">
        <MessageScrollerViewport className="scrollbar-gutter-both">
          <MessageScrollerContent className="mx-auto w-full max-w-3xl p-4">
            {messages.map((message, index) => <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === "user"} className="[content-visibility:visible]">
              {message.role === "user"
                ? <Message align="end"><MessageContent><Bubble align="end" variant="muted"><BubbleContent>{textOf(message)}</BubbleContent></Bubble></MessageContent></Message>
                : <Message><MessageContent className="gap-4">
                    {chartTiles(message.parts).map(tile =>
                      <Chart key={`${tile.spec.resultId}:${tile.spec.kind}:${tile.spec.x}:${tile.spec.y}`} {...tile} />)}
                    <Streamdown className="leading-relaxed">{textOf(message)}</Streamdown>
                    {!offline && status === "ready" && index === messages.length - 1 && <Feedback key={message.id} sessionId={id} />}
                  </MessageContent></Message>}
            </MessageScrollerItem>)}
            {waiting && <MessageScrollerItem messageId="waiting">
              <Marker role="status"><MarkerContent className="shimmer">Reading the data</MarkerContent></Marker>
            </MessageScrollerItem>}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
    <div className="mx-auto grid w-full max-w-3xl shrink-0 gap-2 p-4 pt-0">
      {error && <Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>}
      {composer}
      {note}
    </div>
  </main>;
}

function textOf(message?: UIMessage) {
  return message?.parts.map(part => part.type === "text" ? part.text : "").join("") ?? "";
}
