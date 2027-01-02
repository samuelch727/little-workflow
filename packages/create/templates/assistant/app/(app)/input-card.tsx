"use client";

import { CheckIcon, ChevronDownIcon, InboxIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { InputDetails, stateOf, titleOf, useInput } from "@/components/data-input";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * Where something outside sends to, and what the person does over there. Once the first came, the assistant sees what it
 * looks like and goes on by itself. `current` while nobody went on to something else.
 */
export function InputCard({ id, title, chat, current }: { id: string; title: string; chat: string; current: boolean }) {
  const { assistant } = useAssistant();
  const { input, load } = useInput(id), came = input?.came;
  const [open, setOpen] = useState(current);
  const goOn = () => void assistant.did(chat, `sent the first one for ${title}`);
  // Only what comes while it stands here tells the assistant to go on. After a reload there is a button for that.
  const before = useRef<number>(undefined);
  useEffect(() => {
    if (current && before.current === 0 && came && !input!.page) goOn();
    before.current = came;
  }, [came]);
  if (input === null) return <p className="text-sm text-muted-foreground">{title} is not here any more.</p>;
  if (!input) return <Skeleton className="h-16 max-w-md rounded-xl" />;
  const waits = current && !input.page;
  return <Collapsible open={open} onOpenChange={setOpen} className={cn("max-w-md overflow-hidden rounded-xl bg-card", waits && !came ? "shadow-[0_0_0_1.5px_var(--waiting-line)]" : "shadow-raised")}>
    <Item className="rounded-none border-0 text-left outline-none hover:bg-muted/50" render={<CollapsibleTrigger />}>
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant">{came ? <CheckIcon className="size-4" /> : <InboxIcon className="size-4" />}</ItemMedia>
      <ItemContent><ItemTitle>{titleOf(input)}</ItemTitle><ItemDescription>{stateOf(input)}</ItemDescription></ItemContent>
      <ChevronDownIcon className={cn("size-4 text-muted-foreground transition-transform duration-150", open && "rotate-180")} />
    </Item>
    <CollapsibleContent><div className="border-t p-3.5"><InputDetails input={input} onChanged={load} /></div></CollapsibleContent>
    {waits && Boolean(came) && <div className="flex justify-end border-t bg-muted/40 px-2.5 py-2"><Button onClick={goOn}>Go on</Button></div>}
  </Collapsible>;
}
