"use client";

import { BookOpenIcon, ChevronRightIcon, PlusIcon, RepeatIcon, SparklesIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Choices } from "@/components/choices";
import { Either } from "@/components/either";
import { Markdown } from "@/components/markdown";
import { PartList, partsOf, peopleOf, sameOwner, type For } from "@/components/parts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useInBrowser } from "@/hooks/use-in-browser";
import type { Parts } from "@/lib/additions";
import { assistant as pebble } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";
import type { Skill, SkillPart, Written } from "@/lib/skills";

/** What is open: a skill to read, or the form for a new one or a changed one. */
type Open = { read: Skill; part: SkillPart } | { write: Partial<Written>; owner: Owner; id?: string };

/** How a person, their team and the company want things done. */
export function SkillsPage({ skills }: { skills: Parts<SkillPart> | null }) {
  return skills ? <Page skills={skills} /> : <><PageHeader title="Skills" /><NotOn /></>;
}

function Page({ skills }: { skills: Parts<SkillPart> }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // Stays when the dialog closes, so its words are there until it has faded out.
  const [on, setOn] = useState<Open>();
  const show = (next: Open) => { setOn(next); setOpen(true); };
  const done = () => { setOpen(false); router.refresh(); };

  const people = peopleOf(skills), parts = partsOf(skills);
  const waiting = parts.flatMap(part => part.change ? part.skills.filter(skill => skill.waiting).map(skill => ({ skill, part })) : []);
  const none = !waiting.length && parts.every(({ skills }) => skills.length === 0);
  const start = (write: Partial<Written> = {}) => show({ write, owner: skills.yours.owner });

  return <>
    <PageHeader title="Skills" actions={<Button onClick={() => start()}><PlusIcon data-icon="inline-start" />Write a skill</Button>} />
    {none ? <Nothing onStart={start} /> : <PartList parts={skills} page="/skills"
      rows={part => part.skills.filter(({ waiting }) => !waiting).map(skill => <Row key={skill.id} skill={skill} onOpen={() => show({ read: skill, part })} />)}>
      {waiting.map(({ skill, part }) => <Learned key={skill.id} skill={skill} owner={part.owner} who={people.find(each => each.part === part)!.label} onRead={() => show({ read: skill, part })} onDone={done} />)}
    </PartList>}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      {on && ("read" in on
        ? <Look key={on.read.id} read={on.read} owner={on.part.owner} may={!on.read.fixed && on.part.change} onChange={write => show({ write, owner: on.part.owner, id: on.read.id })} onDone={done} />
        : <Form key={on.id ?? "new"} {...on} people={people} onDone={done} />)}
    </DialogContent></Dialog>
  </>;
}

/** Something it learned from the chats. It waits for the yes of somebody who may give it. */
function Learned({ skill, owner, who, onRead, onDone }: { skill: Skill; owner: Owner; who: string; onRead: () => void; onDone: () => void }) {
  const { busy, error, run } = useWork();
  return <section className="flex gap-3.5 rounded-2xl bg-card p-4 shadow-raised">
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-assistant-soft text-assistant"><SparklesIcon className="size-4.5" /></span>
    <div className="grid min-w-0 flex-1 gap-3">
      <div><p className="text-sm text-muted-foreground">{pebble} learned this{owner.kind === "person" ? " for you" : `. For: ${who}`}</p><h2 className="text-base font-medium">{skill.title}</h2></div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void run(async () => { await send("PATCH", address(skill.id), { owner, use: true }); onDone(); })}>Use it</Button>
        <Button variant="outline" onClick={onRead}>Read it</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void run(async () => { await send("DELETE", address(skill.id), { owner }); onDone(); })}>No, thanks</Button>
      </div>
    </div>
  </section>;
}

function Row({ skill: { title, always, by, changedAt, fixed }, onOpen }: { skill: Skill; onOpen: () => void }) {
  const Icon = always ? RepeatIcon : BookOpenIcon;
  return <li className="py-2">
    <button type="button" onClick={onOpen} className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Icon className="size-4" /></span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate font-medium">{title}</span>
        <span className="truncate text-sm text-muted-foreground">{always && "In every chat · "}{fixed ? `Comes with ${pebble}` : <>{by && `${by}, `}<Day at={changedAt} inside={!!by || always} /></>}</span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  </li>;
}

/** The server does not know the person's time zone, so the day is written once the page runs in the browser. */
function Day({ at, inside }: { at: string; inside: boolean }) {
  const here = useInBrowser();
  return <time dateTime={at}>{!here ? "\u00a0" : inside ? inSentence(dayWords(at)) : dayWords(at)}</time>;
}

const address = (id: string) => `/api/skills/${id}`;

/** Reads one skill, and takes it out. */
function Look({ read: skill, owner, may, onChange, onDone }: { read: Skill; owner: Owner; may: boolean; onChange: (written: Written) => void; onDone: () => void }) {
  const [written, setWritten] = useState<Written>();
  const [removing, setRemoving] = useState(false);
  const { busy, error, run } = useWork();
  const { id, title, waiting } = skill;
  // Only what a person opens is loaded. `run` keeps the sentence when that goes wrong.
  useEffect(() => {
    void run(async () => setWritten(await send<Written>("GET", `${address(id)}?${new URLSearchParams({ ...owner })}`)));
  }, [id]);
  return <>
    <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
    {written ? <div className="grid gap-4">
      <div className="grid gap-1"><h3 className="text-sm text-muted-foreground">When</h3><p>{written.when ?? "In every chat"}</p></div>
      <div className="grid gap-1"><h3 className="text-sm text-muted-foreground">What it does</h3><Markdown>{written.what}</Markdown></div>
    </div> : !error && <div role="status" aria-label="Loading" className="grid gap-3"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-1/2" /></div>}
    <FieldError>{error}</FieldError>
    {written && may && <DialogFooter>
      {removing
        ? <><Button variant="ghost" autoFocus onClick={() => setRemoving(false)}>Keep it</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void run(async () => { await send("DELETE", address(id), { owner }); onDone(); })}>{owner.kind === "person" ? "Delete it" : "Delete for everyone"}</Button></>
        : <><Button variant="ghost" onClick={() => setRemoving(true)}>Delete</Button>
            {waiting
              ? <Button disabled={busy} onClick={() => void run(async () => { await send("PATCH", address(id), { owner, use: true }); onDone(); })}>Use it</Button>
              : <Button variant="outline" onClick={() => onChange(written)}>Change</Button>}</>}
    </DialogFooter>}
  </>;
}

/** Writes a new skill, or changes one. */
function Form({ write, owner, id, people, onDone }: { write: Partial<Written>; owner: Owner; id?: string; people: For<SkillPart>[]; onDone: () => void }) {
  const [title, setTitle] = useState(write.title ?? "");
  const [always, setAlways] = useState(!!write.what && write.when === undefined);
  const [when, setWhen] = useState(write.when ?? "");
  const [what, setWhat] = useState(write.what ?? "");
  const [to, setTo] = useState(people.findIndex(({ part }) => sameOwner(part.owner, owner)));
  const { busy, error, run } = useWork();
  const ready = title.trim() && what.trim() && (always || when.trim());

  async function save() {
    const written = { title, what, ...!always && { when } };
    const chosen = people[to]!.part.owner;
    if (id) await send("PATCH", address(id), { owner, to: chosen, ...written });
    else await send("POST", "/api/skills", { owner: chosen, ...written });
    onDone();
  }
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(save); }}>
    <DialogHeader><DialogTitle>{id ? "Change this skill" : "Write a skill"}</DialogTitle>{!id && <DialogDescription>How you want {pebble} to do something.</DialogDescription>}</DialogHeader>
    <FieldGroup>
      <Field><FieldLabel htmlFor="skill-title">Name</FieldLabel><Input id="skill-title" required maxLength={200} placeholder="Order more tyres" value={title} onChange={event => setTitle(event.target.value)} /></Field>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">When does {pebble} need it?</FieldLegend>
        <Either name="skill-when" value={always} options={[["Sometimes", false], ["In every chat", true]]} onChange={setAlways} />
        {!always && <Input aria-label="When" required maxLength={800} placeholder="Somebody says that a part runs low" value={when} onChange={event => setWhen(event.target.value)} />}
      </FieldSet>
      <Field><FieldLabel htmlFor="skill-what">What should it do?</FieldLabel><Textarea id="skill-what" required rows={4} className="max-h-72" placeholder={"Look up the last order first.\nAsk before you order more than ten."} value={what} onChange={event => setWhat(event.target.value)} /></Field>
      <FieldSet className="gap-2">
        <FieldLegend variant="label">Who gets it?</FieldLegend>
        <Choices label="Who gets it?" value={to} onChange={setTo} choices={people.map(({ part, ...each }, index) => (
          { ...each, off: part.change ? undefined : index === people.length - 1 ? "Only an admin can do this." : "Only who can update its memory can do this." }
        ))} />
      </FieldSet>
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="submit" disabled={busy || !ready}>Save</Button></DialogFooter>
  </form>;
}

const examples: Written[] = [
  { title: "Answer in two sentences", what: "Answer in two sentences at most. Offer to say more." },
  { title: "Order more tyres", when: "Somebody says that a tyre runs low", what: "Look up the last order first.\nAsk before you order more than ten." },
];

function Nothing({ onStart }: { onStart: (written: Written) => void }) {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark presence="idle" className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">No skills yet</EmptyTitle>
      <EmptyDescription className="text-base">Write down how you want something done, and {pebble} does it that way. For example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {examples.map(example => <Button key={example.title} variant="outline" className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" onClick={() => onStart(example)}>
        {example.when === undefined ? <RepeatIcon className="text-muted-foreground" /> : <BookOpenIcon className="text-muted-foreground" />}{example.title}
      </Button>)}
    </EmptyContent>
  </Empty>;
}

/** Only a developer sees this, before the assistant is in LittleDB, or while the app's key has no Memory permission. */
function NotOn() {
  const { place } = useAssistant();
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Skills are not on yet</EmptyTitle>
      <EmptyDescription className="text-base">{place.kind === "deployed"
        ? "This app's key can't open them. Turn on Memory for it in LittleDB. The README has the steps."
        : `You can write skills here once ${pebble} runs in LittleDB. The README says how.`}</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}
