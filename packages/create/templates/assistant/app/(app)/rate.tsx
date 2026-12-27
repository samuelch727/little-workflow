"use client";

import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { useState } from "react";
import { Reveal } from "@/components/reveal";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

const question = "What should it have done?";

/** Thumbs are what LittleDB learns from. The newest reply shows them, older ones on hover or focus. */
export function Rate({ message, chat, newest }: { message: string; chat: string; newest: boolean }) {
  const { busy, error, run } = useWork();
  const [thumbs, setThumbs] = useState<"up" | "down">();
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");

  const rate = (thumbs: "up" | "down", comment?: string) => run(async () => {
    setThumbs(thumbs);
    setAsking(thumbs === "down" && comment === undefined);
    await send("POST", "/api/feedback", { messageId: message, sessionId: chat, thumbs, ...comment?.trim() && { comment: comment.trim() } });
  });
  return <div className={cn("-mt-1 grid gap-1 transition-opacity duration-150", !newest && !thumbs && "opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 max-md:hidden")}>
    <div className="-ml-1.5 flex items-center gap-1 text-muted-foreground">
      <Button variant="ghost" size="icon-sm" aria-label="Good reply" className="active:scale-90" aria-pressed={thumbs === "up"} disabled={busy} onClick={() => void rate("up")}><ThumbsUpIcon className={cn(thumbs === "up" && "fill-current text-foreground")} /></Button>
      <Button variant="ghost" size="icon-sm" aria-label="Bad reply" className="active:scale-90" aria-pressed={thumbs === "down"} disabled={busy} onClick={() => void rate("down")}><ThumbsDownIcon className={cn(thumbs === "down" && "fill-current text-foreground")} /></Button>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
    <Reveal open={asking}><form className="max-w-md" onSubmit={event => { event.preventDefault(); void rate("down", comment); }}><InputGroup>
      <InputGroupInput autoFocus aria-label={question} placeholder={question} value={comment} onChange={event => setComment(event.target.value)} />
      <InputGroupAddon align="inline-end"><InputGroupButton type="submit" variant="secondary">Send</InputGroupButton></InputGroupAddon>
    </InputGroup></form></Reveal>
  </div>;
}
