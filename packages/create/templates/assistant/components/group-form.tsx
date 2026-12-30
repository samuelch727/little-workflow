"use client";

import { CheckIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAssistant } from "@/components/assistant";
import { useColleagues } from "@/components/assistant-form";
import { AssistantMark } from "@/components/assistant-mark";
import { useGroups } from "@/components/groups";
import { PeoplePicker } from "@/components/people-picker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { Group, GroupForm as Form } from "@/lib/groups";
import { namesOf } from "@/lib/names";
import { groupPage } from "@/lib/places";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

type Props = {
  /** The one to change. Without it, the form makes a new one. */
  group?: Group;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Makes a group chat, or changes it. */
export function GroupForm({ open, onOpenChange, ...props }: Props) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"><Fields {...props} onDone={() => onOpenChange(false)} /></DialogContent>
  </Dialog>;
}

function Fields({ group, onDone }: Pick<Props, "group"> & { onDone: () => void }) {
  const { state, me } = useAssistant();
  const { store } = useGroups();
  const router = useRouter();
  const { busy, error, run } = useWork();
  const { people: everyone } = useColleagues();
  const [form, setForm] = useState<Form>(() => ({
    name: group?.name ?? "", people: group?.people.flatMap(({ id }) => id === me.id ? [] : id) ?? [], assistants: group?.assistants.map(({ id }) => id) ?? [],
  }));
  const fill = (change: Partial<Form>) => setForm({ ...form, ...change });
  // Somebody else may have added one that this person doesn't have.
  const assistants = [...state.assistants, ...group?.assistants.filter(({ id }) => !state.assistants.some(each => each.id === id)) ?? []];
  const picked = state.assistants.filter(({ id }) => form.assistants.includes(id));

  async function save() {
    if (group) await send("PATCH", `/api/groups/${group.id}`, form);
    else router.push(groupPage(await store.make(form)));
    onDone();
  }
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(save); }}>
    <DialogHeader><DialogTitle>{group ? `Change ${group.name}` : "New group chat"}</DialogTitle></DialogHeader>
    <FieldGroup>
      <Field><FieldLabel htmlFor="group-name">Name</FieldLabel><Input id="group-name" required maxLength={60} placeholder="Spring campaign" value={form.name} onChange={event => fill({ name: event.target.value })} /></Field>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">People</FieldLegend>
        <PeoplePicker label="People" from={everyone} first={me} people={form.people} whole={false} onPick={({ people }) => fill({ people })} />
      </FieldSet>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">Assistants</FieldLegend>
        {assistants.length === 0 ? <FieldDescription>You don't share an assistant with anyone yet. You can add one later.</FieldDescription> : <div className="flex flex-wrap gap-1.5">
          {assistants.map(({ id, name, stone }) => {
            const on = form.assistants.includes(id);
            return <Button key={id} type="button" variant={on ? "default" : "outline"} aria-pressed={on} className="h-9 gap-1.5 rounded-full pr-3 pl-2 md:h-8"
              onClick={() => fill({ assistants: on ? form.assistants.filter(each => each !== id) : [...form.assistants, id] })}>
              <span className="swap place-items-center"><AssistantMark stone={stone} data-off={on || undefined} className="size-5!" /><CheckIcon data-off={!on || undefined} /></span>{name}
            </Button>;
          })}
        </div>}
        {picked.map(({ id, name, people }) => {
          const others = everyone.filter(each => form.people.includes(each.id) && !people.some(({ id }) => id === each.id));
          return others.length > 0 && <FieldDescription key={id} className="arrive">{namesOf(others)} {others.length > 1 ? "don't" : "doesn't"} have {name}. Here they can ask it, but not update its memory.</FieldDescription>;
        })}
      </FieldSet>
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="submit" disabled={busy || !form.name.trim() || !group && !form.people.length}>{group ? "Save" : "Create"}</Button></DialogFooter>
  </form>;
}
