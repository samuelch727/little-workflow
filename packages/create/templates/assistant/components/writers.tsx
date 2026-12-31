"use client";

import { useAssistant } from "@/components/assistant";
import { Either } from "@/components/either";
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
    <Either name="writers" value={writers === null} options={[["Everyone", true], ["Only these people", false]]} onChange={everyone => onChange(everyone ? null : writers ?? [])} />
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
