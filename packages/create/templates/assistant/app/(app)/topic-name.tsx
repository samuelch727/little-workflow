"use client";

import { PencilIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";

/** The name of a topic in the bar on top of the page. A click changes it. */
export function TopicName({ id, name }: { id: string; name?: string }) {
  const { assistant } = useAssistant();
  const [draft, setDraft] = useState<string>();
  const [failed, setFailed] = useState(false);

  async function save() {
    const wanted = draft?.trim();
    setDraft(undefined);
    setFailed(false);
    if (wanted && wanted !== name) await assistant.rename(id, wanted).catch(() => setFailed(true));
  }
  if (draft !== undefined) return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <Input autoFocus aria-label="Name of this topic" maxLength={longestName} value={draft} className="h-8 w-[min(22rem,60vw)] font-medium focus-visible:ring-0"
      onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} onBlur={() => void save()}
      onKeyDown={event => { if (event.key === "Escape") setDraft(undefined); }} />
  </form>;
  return <span className="flex min-w-0 items-center gap-2">
    <button type="button" title="Rename" onClick={() => setDraft(name ?? "")}
      className="group/name -mx-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
      <span className="truncate">{name ?? "New topic"}</span>
      <PencilIcon className="size-3.5 shrink-0 text-muted-foreground transition-opacity duration-150 md:opacity-0 md:group-hover/name:opacity-100 md:group-focus-visible/name:opacity-100" />
    </button>
    {failed && <span role="alert" className="shrink-0 text-sm font-normal text-destructive">Not renamed. Try again.</span>}
  </span>;
}

/** A topic with no message yet. The person can name it here, or start with a message, which then becomes its name. */
export function NewTopic({ id, toMessage }: { id: string; toMessage: () => void }) {
  const { assistant, state } = useAssistant();
  const [name, setName] = useState(state.names[id] ?? "");
  // A phone would open its keyboard over half of the page.
  useEffect(() => { if (matchMedia("(pointer: fine)").matches) toMessage(); }, []);
  return <Empty>
    <EmptyHeader><EmptyMedia className="enter"><AssistantMark className="size-14" /></EmptyMedia></EmptyHeader>
    <EmptyContent className="enter max-w-md [--i:1]">
      <form className="w-full" onSubmit={event => { event.preventDefault(); toMessage(); }}>
        <input aria-label="Name of this topic" placeholder="Name this topic" maxLength={longestName} value={name}
          onChange={event => { setName(event.target.value); void assistant.rename(id, event.target.value.trim()); }}
          className="w-full bg-transparent text-center text-2xl font-medium tracking-tight outline-none placeholder:text-muted-foreground/60" />
      </form>
      <EmptyDescription className="text-base">{name.trim() ? "You can change it later, in the bar above." : "Or just start writing. Your first message becomes its name."}</EmptyDescription>
    </EmptyContent>
  </Empty>;
}

const longestName = 80;
