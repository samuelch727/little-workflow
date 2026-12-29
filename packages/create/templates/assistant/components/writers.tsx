"use client";

import { useAssistant } from "@/components/assistant";
import { PeoplePicker } from "@/components/people-picker";
import type { Colleague } from "@/lib/assistants";
import { namesOf } from "@/lib/names";

type Props = {
  /** Everyone who reads this memory. */
  readers: Colleague[];
  /** Can always update it. */
  first?: { id: string; name: string };
  /** Null when everyone who reads it can update it. */
  writers: string[] | null;
  onChange: (writers: string[] | null) => void;
};

/** Says who can update a shared memory: everyone who reads it, or only some of them. */
export function Writers({ readers, first, writers, onChange }: Props) {
  return <>
    <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
      {([["Everyone", null], ["Only these people", writers ?? []]] as const).map(([words, to]) => <label key={words}
        className="grid h-8 cursor-pointer place-items-center rounded-md text-sm text-muted-foreground transition-colors has-checked:bg-background has-checked:font-medium has-checked:text-foreground has-checked:shadow-raised has-focus-visible:ring-3 has-focus-visible:ring-ring/50 max-md:h-10">
        <input type="radio" name="writers" className="sr-only" checked={(writers === null) === (to === null)} onChange={() => onChange(to && [...to])} />{words}
      </label>)}
    </div>
    {writers && <PeoplePicker label="Who can update the memory" from={readers} people={writers} whole={false} first={first} onPick={({ people }) => onChange(people)} />}
  </>;
}

/** The same in words, such as "Only you and Rio Chain". */
export function useWriters(writers: { id: string; name: string }[] | null | undefined, everyone = "Everyone here") {
  const { me } = useAssistant();
  if (!writers) return everyone;
  const inOrder = [...writers].sort((a, b) => Number(b.id === me.id) - Number(a.id === me.id));
  return `Only ${namesOf(inOrder.map(({ id, name }) => ({ name: id === me.id ? "you" : name })))}`;
}
