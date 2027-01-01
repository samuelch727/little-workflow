"use client";

import { WorkflowIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import type { Entry } from "@/lib/entries";

/**
 * The assistant noticed that a job comes back. A press on the first button says yes for the person. Without an answer
 * the card goes away with their next message, and the assistant doesn't offer the same job again.
 */
export function Offer({ entry: { call, job, noticed, better }, onAsk }: { entry: Extract<Entry, { kind: "offer" }>; onAsk?: (text: string) => void }) {
  const kept = `no-workflow:${call}`;
  const [no, setNo] = useState(() => localStorage.getItem(kept) !== null);
  if (!onAsk || no) return null;
  return <Item className="max-w-2xl items-start rounded-xl bg-card shadow-raised">
    <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant"><WorkflowIcon className="size-4" /></ItemMedia>
    <ItemContent className="gap-1">
      <ItemTitle className="line-clamp-none">{noticed} Make it a workflow?</ItemTitle>
      <ItemDescription className="line-clamp-none">{better}</ItemDescription>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onAsk(`Make it a workflow: ${job}`)}>Make it a workflow</Button>
        <Button size="sm" variant="outline" onClick={() => { localStorage.setItem(kept, "no"); setNo(true); }}>Not now</Button>
      </div>
    </ItemContent>
  </Item>;
}
