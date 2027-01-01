"use client";

import { ReplyIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppTags } from "@/components/app-tags";
import { Reveal } from "@/components/reveal";
import { Button } from "@/components/ui/button";
import type { Shown } from "@/lib/group-store";
import type { Group } from "@/lib/groups";
import { textOf } from "@/lib/entries";
import { taggedIn } from "@/lib/tags";
import { toMessage } from "./composer";
import { useDraft } from "./draft";
import { useNames } from "./group-line";
import { TagBox } from "./tag-box";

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

/** The message box of a group chat. An @ in it offers the assistants to ask, and the apps they can use here. */
export function GroupComposer({ group, about, onAbout, unsent, onSay }: Props) {
  const { name, assistants } = group;
  const nameOf = useNames(group);
  const [draft, setDraft] = useDraft();
  const apps = useAppTags({ group: group.id }, draft !== "");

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

  return <TagBox id={box} tags={[...assistants, ...apps]} to={name} value={draft} onChange={setDraft} onSend={() => { if (draft.trim()) { onSay(draft.trim(), about); setDraft(""); } }} box={{
    placeholder: assistants[0] ? `Message, or @${assistants[0].name}` : `Message ${name}`,
    onKeyDown: event => {
      if (event.key !== "Escape" || !about) return;
      onAbout();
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
  </TagBox>;
}

export const wordsOf = (message: Shown) => message.kind === "person" ? message.text : textOf(message.message);
