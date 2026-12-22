"use client";

import type { UIMessage } from "ai";
import { ArrowUp, Check, LoaderCircle, Square, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { DashboardToolOutput } from "../dashboard/api.ts";
import { isTool, type ToolPart } from "./drawing.ts";

export function Conversation({ messages, busy, error }: { messages: UIMessage[]; busy: boolean; error?: Error }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [messages, busy]);
  const waiting = busy && messages.at(-1)?.role === "user";
  return (
    <div className="grid gap-5 p-4" aria-live="polite">
      {messages.map(message => message.role === "user" ? (
        <p key={message.id} className="ml-8 justify-self-end rounded-2xl rounded-br-md bg-secondary px-3.5 py-2 text-sm whitespace-pre-wrap">{textOf(message)}</p>
      ) : (
        <div key={message.id} className="grid gap-2 text-sm leading-6">
          {message.parts.map((part, index) => part.type === "text"
            ? part.text.trim() && <p key={index} className="whitespace-pre-wrap">{part.text.trim()}</p>
            : isTool(part) && <Step key={part.toolCallId} part={part} live={busy && message === messages.at(-1)} />)}
        </div>
      ))}
      {waiting && <p className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" />Thinking</p>}
      {error && <p role="alert" className="text-sm text-destructive">The assistant stopped: {error.message}</p>}
      <div ref={end} />
    </div>
  );
}

const textOf = (message: UIMessage) => message.parts.map(part => part.type === "text" ? part.text : "").join("");

const steps: Record<string, [doing: string, done: string]> = {
  headcount: ["Looking up headcount", "Looked up headcount"],
  attrition: ["Looking up leavers", "Looked up leavers"],
  leave_taken: ["Looking up leave", "Looked up leave"],
  open_roles: ["Looking up open roles", "Looked up open roles"],
  render_dashboard: ["Drawing the dashboard", "Drew the dashboard"],
  edit_dashboard: ["Changing the dashboard", "Changed the dashboard"],
  read_dashboard: ["Reading the dashboard", "Read the dashboard"],
};

function Step({ part, live }: { part: ToolPart; live: boolean }) {
  const name = part.type.slice("tool-".length);
  const [doing, done] = steps[name] ?? ["Working", "Done"];
  const output = part.output as DashboardToolOutput | undefined;
  const refused = part.state === "output-error" || (part.state === "output-available" && output?.ok === false);
  const running = part.state !== "output-available" && part.state !== "output-error";
  if (running && !live) return <p className="text-[13px] text-muted-foreground">Stopped</p>;
  return (
    <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
      {running ? <LoaderCircle className="size-3.5 animate-spin" /> : refused ? <TriangleAlert className="size-3.5" /> : <Check className="size-3.5" />}
      {running ? doing : refused ? (name.endsWith("_dashboard") ? "Found a mistake in the dashboard" : "Couldn’t look that up") : done}
    </p>
  );
}

export function Composer({ placeholder, busy, autoFocus, onSend, onStop }: {
  placeholder: string; busy: boolean; autoFocus?: boolean; onSend: (text: string) => void; onStop: () => void;
}) {
  const [text, setText] = useState("");
  const send = () => {
    if (!text.trim() || busy) return;
    onSend(text.trim());
    setText("");
  };
  return (
    <form
      className="relative rounded-xl border bg-card transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/30"
      onSubmit={event => { event.preventDefault(); send(); }}
    >
      <Textarea
        aria-label={placeholder} placeholder={placeholder} value={text} autoFocus={autoFocus} rows={2}
        className="max-h-48 min-h-20 resize-none border-0 bg-transparent pr-14 text-base shadow-none focus-visible:ring-0 md:text-sm dark:bg-transparent"
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }}
      />
      {busy
        ? <Button type="button" size="icon" variant="secondary" className="absolute right-2.5 bottom-2.5 size-9 rounded-lg" aria-label="Stop" onClick={onStop}><Square className="fill-current" /></Button>
        : <Button type="submit" size="icon" className="absolute right-2.5 bottom-2.5 size-9 rounded-lg" aria-label="Send" disabled={!text.trim()}><ArrowUp /></Button>}
    </form>
  );
}
