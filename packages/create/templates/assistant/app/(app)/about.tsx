"use client";

import { Trash2Icon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantForm } from "@/components/assistant-form";
import { AssistantMark } from "@/components/assistant-mark";
import { firstName, PersonAvatar } from "@/components/person";
import { ShareMenu } from "@/components/share-menu";
import { SidePanel } from "@/components/side-panel";
import { useWriters } from "@/components/writers";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { SharedAssistant } from "@/lib/assistants";
import { presenceOf } from "@/lib/assistant";
import { dayWords, inSentence } from "@/lib/dates";
import type { Part } from "@/lib/memory";
import type { Note } from "@/lib/notes";
import { send, useWork } from "@/lib/send";

/** What a shared assistant is for, what it knows, and who has it. */
export function About() {
  const { name, stone, shared } = useWho();
  const writers = useWriters(shared?.writers);
  if (!shared) return null;
  const { does, team } = shared;
  return <SidePanel narrow title={`About ${name}`} actions={<Menu shared={shared} />}>
    <div className="grid grid-cols-1 gap-7 p-4 text-sm">
      <div className="flex items-center gap-3"><AssistantMark stone={stone} className="size-12" /><p>{does || `${name} helps everyone here.`}</p></div>
      <Section title="Memory"><Knows shared={shared} /></Section>
      <Section title={team ? `Everyone in ${team}` : "Who can use it"}><People people={shared.people} owner={shared.owner} /></Section>
      <Section title="Who can update its memory"><p>{writers}</p></Section>
    </div>
  </SidePanel>;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="grid grid-cols-1 gap-2.5"><h3 className="text-xs font-medium text-muted-foreground">{title}</h3>{children}</section>;
}

/** With more people than this, the person looks for the others by name. */
const few = 8;

export function People({ people, owner }: { people: { id: string; name: string }[]; owner?: string }) {
  const { me } = useAssistant();
  const [words, setWords] = useState("");
  const [all, setAll] = useState(false);
  const looked = words.trim().toLowerCase();
  const found = people.filter(({ name }) => name.toLowerCase().includes(looked));
  const shown = all || looked ? found : found.slice(0, few);
  return <>
    {people.length > few && <Input type="search" aria-label="Find a person" placeholder="Find a person" value={words} onChange={event => setWords(event.target.value)} />}
    {found.length === 0 ? <p className="text-muted-foreground">Nobody with this name.</p> : <ul className="grid grid-cols-1 gap-2">
      {shown.map(({ id, name }) => <li key={id} className="flex items-center gap-2.5">
        <PersonAvatar name={name} size="sm" /><span className="truncate">{name}{id === me.id && <span className="text-muted-foreground"> (you)</span>}</span>
        {id === owner && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Made it</span>}
      </li>)}
    </ul>}
    {shown.length < found.length && <Button variant="ghost" size="sm" className="justify-self-start text-muted-foreground" onClick={() => setAll(true)}>Show all {people.length}</Button>}
  </>;
}

function Knows({ shared: { id, name } }: { shared: SharedAssistant }) {
  const { state } = useAssistant();
  const [part, setPart] = useState<Part | null>();
  const [again, setAgain] = useState(0);
  // What was just said may have taught it something.
  const busy = presenceOf(state, id) === "working";
  useEffect(() => {
    let here = true;
    void fetch(`/api/assistants/${id}`).then(async response => response.ok ? (await response.json() as { part: Part | null }).part : null).catch(() => null).then(part => { if (here) setPart(part); });
    return () => { here = false; };
  }, [id, busy, again]);
  if (part === undefined) return <p role="status" className="text-muted-foreground">Loading</p>;
  if (part === null) return <p className="text-muted-foreground">This app can't open its memory now.</p>;
  if (!part.notes.length) return <p className="text-muted-foreground">Nothing yet. Tell {name} what everyone here should know.</p>;
  return <ul className="divide-y">{part.notes.map(note => <Known key={note.id} note={note} part={part} onGone={() => setAgain(again + 1)} />)}</ul>;
}

function Known({ note: { id, line, by, changedAt }, part, onGone }: { note: Note; part: Part; onGone: () => void }) {
  const { busy, error, run } = useWork();
  const [forgetting, setForgetting] = useState(false);
  return <li className="grid gap-2 py-2.5 first:pt-0">
    <div className="flex items-start gap-2">
      <p className="min-w-0 flex-1">{line}<span className="block text-xs text-muted-foreground">{by ? `${firstName(by)}, ${inSentence(dayWords(changedAt))}` : dayWords(changedAt)}</span></p>
      {part.forget && !forgetting && <Button variant="ghost" size="icon-sm" aria-label="Forget this for everyone" title="Forget for everyone" className="text-muted-foreground max-md:size-10" onClick={() => setForgetting(true)}><Trash2Icon /></Button>}
    </div>
    {forgetting && <div className="flex gap-2">
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => void run(async () => { await send("DELETE", "/api/memory", { owner: part.owner, note: id }); onGone(); })}>Forget for everyone</Button>
      <Button size="sm" variant="ghost" autoFocus onClick={() => setForgetting(false)}>Keep it</Button>
    </div>}
    <FieldError>{error}</FieldError>
  </li>;
}

/** Changing it, leaving it and deleting it. */
function Menu({ shared }: { shared: SharedAssistant }) {
  const { assistant } = useAssistant();
  const [changing, setChanging] = useState(false);
  const { id, name, people, team, may } = shared;
  return <>
    <ShareMenu name={name} onChange={may.change ? () => setChanging(true) : undefined}
      // The last one who leaves it deletes it.
      leave={team === undefined && people.length > 1 ? "The others keep it, and it remembers what you taught it. Somebody there can add you again." : undefined}
      remove={!may.change ? undefined : team ? `Everyone's conversation with it is deleted. Its memory stays with ${team}.` : "Everyone's conversation with it and its whole memory are deleted. This can't be undone."}
      onEnd={async leave => { await send("DELETE", `/api/assistants/${id}`, { leave }); void assistant.refresh(); }} />
    <AssistantForm assistant={shared} open={changing} onOpenChange={setChanging} />
  </>;
}
