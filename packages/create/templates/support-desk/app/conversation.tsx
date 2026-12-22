"use client";

import { useChat } from "@ai-sdk/react";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { DefaultChatTransport, getToolName, isToolUIPart, type UIMessage } from "ai";
import { ArrowUpIcon, CheckIcon, MessageCircleIcon } from "lucide-react";
import { useState } from "react";
import { Streamdown } from "streamdown";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Message, MessageContent } from "@/components/ui/message";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Feedback } from "./feedback";
import type { Customer } from "./support-desk";

const actions: Record<string, string> = {
  list_orders: "Looked up your orders",
  lookup_order: "Looked up the order",
  read_policy: "Read the shop policy",
  refund_order: "Asked for the refund",
  exchange_item: "Asked for the exchange",
  update_address: "Asked for the new address",
  hand_over: "Handed over to a person",
};

function suggestions({ id, deliveredOn }: Customer["order"]) {
  return deliveredOn
    ? [`Can I get a refund for ${id}?`, `I'd like to exchange ${id}.`, `Where is ${id}?`]
    : [`Where is ${id}?`, `Change the address on ${id} to 12 Hill Road.`, `Can I get a refund for ${id}?`];
}

export function headers(customerId: string, code: string) {
  return { "content-type": "application/json", "x-desk-customer": customerId, authorization: `Bearer ${code}` };
}

export function Conversation({ customer, code, agentUrl, feedback }: {
  customer: Customer; code: string; agentUrl?: string; feedback: boolean;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [transport] = useState(() => agentUrl
    ? littleAgent(agentUrl, {
        user: async () => {
          const response = await fetch("/api/agent-token", { method: "POST", headers: headers(customer.id, code) });
          if (!response.ok) throw new Error("Sample sign-in failed. Check the access code.");
          return (await response.json() as { token: string }).token;
        },
      }).transport()
    : new DefaultChatTransport({
        api: "/api/chat",
        prepareSendMessagesRequest: ({ messages }) => ({
          body: { id, customer: customer.id, messages: messages.map(({ id, role, parts }) => ({ id, role,
            parts: parts.filter(part => part.type === "text").map(({ type, text }) => ({ type, text })) })) },
        }),
      }));
  const { messages, sendMessage, status, error } = useChat({ id, transport });
  const [input, setInput] = useState("");
  const waiting = status === "submitted" || (status === "streaming" && messages.at(-1)?.parts.at(-1)?.type !== "text");

  function send(text: string) {
    if (!text.trim() || status === "submitted" || status === "streaming") return;
    void sendMessage({ text });
    setInput("");
  }

  return <>
    {messages.length === 0
      ? <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><MessageCircleIcon /></EmptyMedia>
            <EmptyTitle className="text-lg">Hi {customer.name}, how can we help?</EmptyTitle>
            <EmptyDescription>Ask about an order, a return or an exchange.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {suggestions(customer.order).map(text =>
              <Button key={text} variant="outline" className="h-auto w-full justify-start py-2 text-left whitespace-normal" onClick={() => send(text)}>{text}</Button>)}
          </EmptyContent>
        </Empty>
      : <MessageScrollerProvider autoScroll>
          <MessageScroller className="flex-1">
            <MessageScrollerViewport className="scrollbar-gutter-auto">
              <MessageScrollerContent className="p-4">
                {messages.map(message => <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === "user"} className="[content-visibility:visible]">
                  {message.role === "user"
                    ? <Message align="end"><MessageContent><Bubble align="end"><BubbleContent>{textOf(message)}</BubbleContent></Bubble></MessageContent></Message>
                    : <Message><MessageContent>
                        {message.parts.map(part => isToolUIPart(part) && part.state === "output-available" && actions[getToolName(part)] &&
                          <Marker key={part.toolCallId}><MarkerIcon><CheckIcon /></MarkerIcon><MarkerContent>{actions[getToolName(part)]}</MarkerContent></Marker>)}
                        <Streamdown className="leading-relaxed">{textOf(message)}</Streamdown>
                        {feedback && status === "ready" && <Feedback messageId={message.id} sessionId={id} customerId={customer.id} code={code} />}
                      </MessageContent></Message>}
                </MessageScrollerItem>)}
                {waiting && <MessageScrollerItem messageId="waiting">
                  <Marker role="status"><MarkerContent className="shimmer">Checking</MarkerContent></Marker>
                </MessageScrollerItem>}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>}
    <div className="grid shrink-0 gap-2 p-4 pt-0">
      {error && <Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>}
      <form onSubmit={event => { event.preventDefault(); send(input); }}>
        <InputGroup>
          <InputGroupTextarea
            aria-label="Message" placeholder="Write a message" rows={1} className="min-h-11 py-3" value={input}
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(input); }
            }}
          />
          <InputGroupAddon align="inline-end" className="self-end">
            <InputGroupButton type="submit" variant="default" size="icon-sm" aria-label="Send"><ArrowUpIcon /></InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
      <p className="text-center text-xs text-muted-foreground">
        {agentUrl ? "These customers and orders are made up." : "A stand-in model is answering. Order actions are simulated."}
      </p>
    </div>
  </>;
}

function textOf(message?: UIMessage) {
  return message?.parts.map(part => part.type === "text" ? part.text : "").join("") ?? "";
}
