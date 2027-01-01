"use client";

import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { AppInitial } from "@/components/app-tags";
import { AssistantMark } from "@/components/assistant-mark";
import type { AppTag } from "@/lib/app-tags";
import { tagBegun } from "@/lib/tags";
import { cn } from "@/lib/utils";
import { Composer } from "./composer";

/** What an @ can name: an assistant, which has a stone, or an app. */
export type Tag = { id: string; name: string; stone: number } | AppTag;

/** A message box in which an @ offers names to pick from. */
export function TagBox({ tags, box, ...composer }: ComponentProps<typeof Composer> & { tags: Tag[] }) {
  const { id, value: draft, onChange } = composer;
  const [cursor, setCursor] = useState(0);
  const [marked, setMarked] = useState(0);
  // Escape closes the list until something else is written.
  const [closed, setClosed] = useState<string>();
  const begun = closed === draft ? undefined : tagBegun(draft, cursor, tags);
  const choice = begun && Math.min(marked, begun.choices.length - 1);
  const optionOf = (tag: Tag) => `${id}-tag-${tag.id}`;

  function pick(at: number) {
    const tag = `@${begun!.choices[at]!.name} `;
    const end = begun!.start + tag.length;
    flushSync(() => onChange(draft.slice(0, begun!.start) + tag + draft.slice(cursor).trimStart()));
    const area = document.getElementById(id) as HTMLTextAreaElement;
    area.focus();
    area.setSelectionRange(end, end);
    setCursor(end);
    setMarked(0);
  }

  return <div className="relative">
    {begun && <ul id={`${id}-tags`} role="listbox" aria-label="Who or what to ask" className="arrive absolute bottom-full left-0 z-10 mb-1.5 max-h-64 w-full max-w-xs overflow-y-auto rounded-xl bg-popover p-1 shadow-floating">
      {begun.choices.map((tag, at) => <li key={tag.id} id={optionOf(tag)} role="option" aria-selected={at === choice} ref={at === choice ? inView : undefined}
        className={cn("flex h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-sm max-md:h-11", at === choice && "bg-muted")}
        // The box keeps the cursor.
        onPointerDown={event => event.preventDefault()} onPointerMove={() => setMarked(at)} onClick={() => pick(at)}>
        {"stone" in tag ? <AssistantMark stone={tag.stone} className="size-6" /> : <AppInitial of={tag.name} className={cn("size-6 rounded-md text-xs", at === choice && "bg-background")} />}
        <span className="truncate">{tag.name}</span>
        {"signIn" in tag && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Sign in first</span>}
      </li>)}
    </ul>}
    <Composer {...composer} box={{
      ...box,
      "aria-autocomplete": "list", "aria-controls": begun && `${id}-tags`, "aria-activedescendant": begun && optionOf(begun.choices[choice!]!),
      onSelect: event => setCursor(event.currentTarget.selectionEnd),
      onKeyDown: event => {
        if (event.nativeEvent.isComposing) return;
        if (!begun) return box?.onKeyDown?.(event);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") setMarked((choice! + (event.key === "ArrowDown" ? 1 : -1) + begun.choices.length) % begun.choices.length);
        else if (event.key === "Enter" && !event.shiftKey || event.key === "Tab") pick(choice!);
        else if (event.key === "Escape") setClosed(draft);
        else return;
        event.preventDefault();
      },
    }} />
  </div>;
}

/** With many names the marked one can be below the edge of the list. */
const inView = (option: HTMLElement | null) => option?.scrollIntoView({ block: "nearest" });
