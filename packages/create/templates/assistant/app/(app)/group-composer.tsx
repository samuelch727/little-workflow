"use client";

import { ReplyIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { AssistantMark } from "@/components/assistant-mark";
import { Reveal } from "@/components/reveal";
import { Button } from "@/components/ui/button";
import type { Shown } from "@/lib/group-store";
import type { Group } from "@/lib/groups";
import { textOf } from "@/lib/entries";
import { tagBegun, taggedIn } from "@/lib/tags";
import { cn } from "@/lib/utils";
import { Composer, toMessage } from "./composer";
import { useDraft } from "./draft";
import { useNames } from "./group-line";

type Props = {
  group: Group;
  /** The message that this one replies to. */
  about?: Shown;
  onAbout: (message?: Shown) => void;
  /** What could not be sent. It goes back into the box. */
  unsent?: { text: string };
  onSay: (text: string, about?: Shown) => void;
};

const box = "group-message";

/** The message box of a group chat. An @ in it offers the assistants to ask. */
export function GroupComposer({ group, about, onAbout, unsent, onSay }: Props) {
  const { name, assistants } = group;
  const nameOf = useNames(group);
  const [draft, setDraft] = useDraft();
  const [cursor, setCursor] = useState(0);
  const [marked, setMarked] = useState(0);
  // Escape closes the list until something else is written.
  const [closed, setClosed] = useState<string>();
  const begun = closed === draft ? undefined : tagBegun(draft, cursor, assistants);
  const choice = begun && Math.min(marked, begun.choices.length - 1);

  // Whoever replies to an assistant wants it to hear that.
  const [replied, setReplied] = useState(about);
  if (replied !== about) {
    setReplied(about);
    const tags = replied?.kind === "answer" && draft.trim() === `@${replied.assistant?.name}` ? "" : draft;
    const to = about?.kind === "answer" ? about.assistant : undefined;
    setDraft(to && !taggedIn(tags, [to]).length ? `@${to.name} ${tags}` : tags);
  }
  useEffect(() => { if (about) toMessage(box); }, [about]);
  const [back, setBack] = useState(unsent);
  if (back !== unsent) {
    setBack(unsent);
    if (unsent && !draft) setDraft(unsent.text);
  }

  function pick(at: number) {
    const tag = `@${begun!.choices[at]!.name} `;
    const end = begun!.start + tag.length;
    flushSync(() => setDraft(draft.slice(0, begun!.start) + tag + draft.slice(cursor).trimStart()));
    const area = document.getElementById(box) as HTMLTextAreaElement;
    area.focus();
    area.setSelectionRange(end, end);
    setCursor(end);
    setMarked(0);
  }

  return <div className="relative">
    {begun && <ul id="who-to-ask" role="listbox" aria-label="Who to ask" className="arrive absolute bottom-full left-0 z-10 mb-1.5 max-h-64 min-w-56 overflow-y-auto rounded-xl bg-popover p-1 shadow-floating">
      {begun.choices.map(({ id, name, stone }, at) => <li key={id} id={`ask-${id}`} role="option" aria-selected={at === choice}
        className={cn("flex h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-sm max-md:h-11", at === choice && "bg-muted")}
        // The box keeps the cursor.
        onPointerDown={event => event.preventDefault()} onPointerMove={() => setMarked(at)} onClick={() => pick(at)}>
        <AssistantMark stone={stone} className="size-6" />{name}
      </li>)}
    </ul>}
    <Composer id={box} to={name} value={draft} onChange={setDraft} onSend={() => { if (draft.trim()) { onSay(draft.trim(), about); setDraft(""); } }} box={{
      placeholder: assistants[0] ? `Message, or @${assistants[0].name}` : `Message ${name}`,
      "aria-autocomplete": "list", "aria-controls": begun && "who-to-ask", "aria-activedescendant": begun && `ask-${begun.choices[choice!]!.id}`,
      onSelect: event => setCursor(event.currentTarget.selectionEnd),
      onKeyDown: event => {
        if (event.nativeEvent.isComposing) return;
        if (begun) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") setMarked((choice! + (event.key === "ArrowDown" ? 1 : -1) + begun.choices.length) % begun.choices.length);
          else if (event.key === "Enter" && !event.shiftKey || event.key === "Tab") pick(choice!);
          else if (event.key === "Escape") setClosed(draft);
          else return;
        } else if (event.key === "Escape" && about) onAbout();
        else return;
        event.preventDefault();
      },
    }}>
      <Reveal open={!!about}>
        <div className="mx-2 mt-2 flex cursor-default items-center gap-1.5 rounded-lg bg-muted/60 py-0.5 pr-0.5 pl-2.5 text-[13px] text-muted-foreground">
          <ReplyIcon aria-label="Reply to" className="size-3.5 shrink-0" />
          <span className="shrink-0 font-medium text-foreground">{about?.kind === "answer" ? about.assistant?.name : nameOf(about?.person)}</span>
          <span className="mr-auto truncate">{about && wordsOf(about)}</span>
          <Button variant="ghost" size="icon-sm" aria-label="Don't reply to it" className="max-md:size-9" onClick={() => onAbout()}><XIcon /></Button>
        </div>
      </Reveal>
    </Composer>
  </div>;
}

export const wordsOf = (message: Shown) => message.kind === "person" ? message.text : textOf(message.message);
