"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { PeoplePicker, type Picked } from "@/components/people-picker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useWriters, Writers } from "@/components/writers";
import type { AssistantForm as Form, listColleagues, SharedAssistant } from "@/lib/assistants";
import { assistantPage } from "@/lib/places";
import { send, useWork } from "@/lib/send";
import { stones } from "@/lib/stones";

type Props = {
  /** The one to change. Without it, the form makes a new one. */
  assistant?: SharedAssistant;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Makes an assistant that several people share, or changes it. */
export function AssistantForm({ open, onOpenChange, ...props }: Props) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"><Fields {...props} onDone={() => onOpenChange(false)} /></DialogContent>
  </Dialog>;
}

function Fields({ assistant: shared, onDone }: Pick<Props, "assistant"> & { onDone: () => void }) {
  const { assistant, state, me } = useAssistant();
  const router = useRouter();
  const { busy, error, run } = useWork();
  const { people: everyone, team: ofTeam } = useColleagues();
  const [form, setForm] = useState<Form>(() => shared
    ? { name: shared.name, does: shared.does, stone: shared.stone, team: shared.team !== undefined, people: shared.people.map(({ id }) => id), writers: shared.writers?.map(({ id }) => id) ?? null }
    : { name: "", does: "", stone: state.assistants.length % (stones.length - 1) + 1, team: false, people: [], writers: null });
  const fill = (change: Partial<Form>) => setForm({ ...form, ...change });
  const first = shared?.people.find(({ id }) => id === shared.owner) ?? me;
  const has = new Set([first.id, ...form.people]);
  const onlyThey = useWriters(shared ? shared.writers : ofTeam.writers);

  /** An assistant is for a whole team or for people, because a team's memory is its own. What was picked last counts. */
  function pick({ people, teams }: Picked) {
    if (!form.team) return fill(teams.length ? { team: true, writers: ofTeam.writers?.map(({ id }) => id) ?? null } : { people });
    fill({ team: false, writers: null, people: [...new Set([...form.people, ...people])] });
  }

  async function save() {
    if (shared) await send("PATCH", `/api/assistants/${shared.id}`, form);
    const { id } = shared ?? await send<{ id: string }>("POST", "/api/assistants", form);
    await assistant.refresh();
    onDone();
    if (!shared) router.push(assistantPage(id));
  }
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(save); }}>
    <DialogHeader><DialogTitle>{shared ? `Change ${shared.name}` : "New assistant"}</DialogTitle></DialogHeader>
    <FieldGroup>
      <div className="flex items-end gap-3">
        <button type="button" aria-label={`Stone: ${stones[form.stone]!.name}. Pick another`} title="Pick another stone" onClick={() => fill({ stone: form.stone % (stones.length - 1) + 1 })}
          className="grid size-14 shrink-0 place-items-center rounded-xl bg-muted outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50"><AssistantMark stone={form.stone} className="size-11" /></button>
        <Field><FieldLabel htmlFor="assistant-name">Name</FieldLabel><Input id="assistant-name" required maxLength={40} placeholder="Finance" value={form.name} onChange={event => fill({ name: event.target.value })} /></Field>
      </div>
      <Field><FieldLabel htmlFor="assistant-does">What it helps with</FieldLabel><Textarea id="assistant-does" rows={2} maxLength={500} placeholder="Invoices, payments and travel costs" value={form.does} onChange={event => fill({ does: event.target.value })} className="min-h-0 resize-none" /></Field>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">Who can use it</FieldLegend>
        {!shared?.team && <PeoplePicker label="Who can use it" from={everyone} first={first} whole={shared ? [] : [me.team]} people={form.team ? [] : form.people} teams={form.team ? [me.team] : []} onPick={pick} />}
        {form.team && <FieldDescription>{shared ? `Everyone in ${shared.team}, and whoever joins it.` : `Whoever joins ${me.team} gets it too.`} It has the memory of {shared?.team ?? me.team}.</FieldDescription>}
      </FieldSet>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">Who can update its memory</FieldLegend>
        {form.team && !(shared ? shared.may.update : ofTeam.may) ? <FieldDescription>{onlyThey}</FieldDescription>
          : <Writers readers={form.team ? ofTeam.readers : everyone.filter(({ id }) => has.has(id))} first={form.team ? me : first} writers={form.writers} onChange={writers => fill({ writers })} />}
      </FieldSet>
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="submit" disabled={busy || !form.name.trim()}>{shared ? "Save" : "Create"}</Button></DialogFooter>
  </form>;
}

type Colleagues = ReturnType<typeof listColleagues>;

export function useColleagues() {
  const [colleagues, setColleagues] = useState<Colleagues>({ people: [], team: { readers: [], writers: null, may: true } });
  useEffect(() => { void fetch("/api/assistants").then(async response => { if (response.ok) setColleagues(await response.json() as Colleagues); }, () => {}); }, []);
  return colleagues;
}
