"use client";

import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { headers } from "./conversation";

export function Feedback({ messageId, sessionId, customerId, code }: { messageId: string; sessionId: string; customerId: string; code: string }) {
  const [thumbs, setThumbs] = useState<"up" | "down">();
  const [comment, setComment] = useState("");
  const [status, setStatus] = useState<"ready" | "sending" | "sent" | "failed">("ready");

  async function send(thumbs: "up" | "down") {
    setThumbs(thumbs);
    setStatus("sending");
    try {
      const response = await fetch("/api/feedback", {
        method: "POST", headers: headers(customerId, code),
        body: JSON.stringify({ messageId, sessionId, thumbs, ...(comment.trim() ? { comment } : {}) }),
      });
      setStatus(response.ok ? "sent" : "failed");
    } catch {
      setStatus("failed");
    }
  }

  const done = status === "sending" || status === "sent";
  return <div className="grid max-w-md gap-2">
    <div className="-ml-1.5 flex items-center gap-0.5">
      <Button variant="ghost" size="icon-sm" aria-label="Helpful" aria-pressed={thumbs === "up"} disabled={done}
        className="text-muted-foreground aria-pressed:text-foreground aria-pressed:[&_svg]:fill-current" onClick={() => void send("up")}><ThumbsUpIcon /></Button>
      <Button variant="ghost" size="icon-sm" aria-label="Not helpful" aria-pressed={thumbs === "down"} disabled={done}
        className="text-muted-foreground aria-pressed:text-foreground aria-pressed:[&_svg]:fill-current" onClick={() => setThumbs("down")}><ThumbsDownIcon /></Button>
      <p role="status" className="ml-1 text-xs text-muted-foreground">
        {status === "sent" ? "Feedback sent" : status === "failed" ? "Feedback could not be saved. Try again." : ""}
      </p>
    </div>
    {thumbs === "down" && !done && <form onSubmit={event => { event.preventDefault(); void send("down"); }}>
      <Field>
        <FieldLabel htmlFor={`why-${messageId}`} className="text-xs text-muted-foreground">What should it have done? Optional.</FieldLabel>
        <InputGroup className="h-9">
          <InputGroupInput id={`why-${messageId}`} autoFocus value={comment} onChange={event => setComment(event.target.value)} />
          <InputGroupAddon align="inline-end"><InputGroupButton type="submit" variant="secondary">Send</InputGroupButton></InputGroupAddon>
        </InputGroup>
      </Field>
    </form>}
  </div>;
}
