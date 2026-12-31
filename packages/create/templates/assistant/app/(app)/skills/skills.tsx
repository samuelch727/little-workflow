"use client";

import { BookOpenIcon, Building2Icon, ChevronRightIcon, LockIcon, PlugIcon, PlusIcon, RepeatIcon, SparklesIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useOptimistic, useState, useTransition, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Either } from "@/components/either";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useInBrowser } from "@/hooks/use-in-browser";
import { assistant as pebble } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { App } from "@/lib/apps";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";
import type { Skill, SkillPart, Skills, Written } from "@/lib/skills";
import { AddApp, AppRow, LookAtApp, type ForApp } from "./apps";
import { Choices, type Choice } from "./choices";

const words = new Intl.ListFormat("en");

/** Who a skill is for, in words. */
type For = Omit<Choice, "off"> & { owner: Owner; may: boolean; connect: boolean };
/** What is open: a skill to read, or the form for a new one or a changed one. The same for an app. */
type Open = { read: Skill; owner: Owner } | { write: Partial<Written>; owner: Owner; id?: string } | { app: App; owner: Owner; connect: boolean } | "add";

/** How a person, their team and the company want things done. */
export function SkillsPage({ skills, failed }: { skills: Skills | null; failed?: string }) {
  if (!skills) return <><PageHeader title="Skills" /><NotOn /></>;
  return <Page skills={skills} failed={failed} />;
}

function Page({ skills, failed }: { skills: Skills; failed?: string }) {
  const { yours, team, company, assistants, shown, choices, readers, offers } = skills;
  const { me } = useAssistant();
  const router = useRouter();
  const [turning, turn] = useTransition();
  const [picked, pick] = useOptimistic(shown);
  const [open, setOpen] = useState(false);
  // Stays when the dialog closes, so its words are there until it has faded out.
  const [on, setOn] = useState<Open>();
  const show = (next: Open) => { setOn(next); setOpen(true); };
  const done = () => { setOpen(false); router.refresh(); };

  const people: For[] = [
    { owner: yours.owner, label: "Only me", who: "Nobody else gets it.", icon: <LockIcon />, may: yours.change, connect: yours.connect },
    { owner: team.owner, label: shown, who: `Everyone in ${words.format(readers.length ? readers : [shown])}.`, icon: <UsersIcon />, may: team.change, connect: team.connect },
    ...assistants.map(({ assistant: { name, stone }, owner, change, connect }) => (
      { owner, label: `Everyone who has ${name}`, who: `Only when they talk to ${name}.`, icon: <AssistantMark stone={stone} />, may: change, connect }
    )),
    { owner: company.owner, label: "Everyone", who: "The whole company.", icon: <Building2Icon />, may: company.change, connect: company.connect },
  ];
  const parts = [yours, team, ...assistants, company];
  const waiting = parts.flatMap(({ owner, change, skills }) => change ? skills.filter(skill => skill.waiting).map(skill => ({ skill, owner })) : []);
  const none = !waiting.length && parts.every(({ skills, apps }) => skills.length + apps.length === 0);
  // Where an app can be connected, from the list or at any address.
  const forApps = people.map((each): ForApp => {
    const mode = !each.connect ? "off" : each.owner.kind === "person" ? offers.mine : offers.others;
    return { ...each, any: mode === "any", listed: mode !== "off" && offers.listed.length > 0 };
  });
  const canAdd = forApps.some(({ any, listed }) => any || listed);
  const broken = failed && parts.flatMap(({ apps }) => apps).find(({ id }) => id === failed);
  const start = (write: Partial<Written> = {}) => show({ write, owner: yours.owner });
  const rows = ({ owner, skills, apps, connect }: SkillPart) => [
    ...skills.filter(({ waiting }) => !waiting).map(skill => <Row key={skill.id} skill={skill} onOpen={() => show({ read: skill, owner })} />),
    ...apps.map(app => <AppRow key={app.id} app={app} owner={owner} onOpen={() => show({ app, owner, connect })} />),
  ];

  return <>
    <PageHeader title="Skills" actions={canAdd
      ? <DropdownMenu>
          <DropdownMenuTrigger render={<Button><PlusIcon data-icon="inline-start" />Add</Button>} />
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => start()}><BookOpenIcon />Write a skill</DropdownMenuItem>
            <DropdownMenuItem onClick={() => show("add")}><PlugIcon />Connect an app</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      : <Button onClick={() => start()}><PlusIcon data-icon="inline-start" />Write one</Button>} />
    {broken && <p role="alert" className="border-b bg-destructive/5 px-4 py-2.5 text-center text-sm text-destructive">Signing in to {broken.title} didn't work. Try again.</p>}
    {none ? <Nothing onStart={start} onConnect={canAdd ? () => show("add") : undefined} /> : <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto grid w-full max-w-3xl gap-9 px-4 py-6">
      {waiting.map(({ skill, owner }) => <Learned key={skill.id} skill={skill} owner={owner} who={people.find(each => each.owner === owner)!.label} onRead={() => show({ read: skill, owner })} onDone={done} />)}
      <Section icon={<LockIcon />} title="Yours" detail="Not shown to anyone else" empty="Nothing here yet.">{rows(yours)}</Section>
      <Section key={shown} busy={turning} icon={<UsersIcon />} title={shown} empty="Nothing here yet." detail={choices.length > 1
        ? <Select value={picked} onValueChange={to => turn(() => { pick(to!); router.replace(`/skills?${new URLSearchParams({ team: to! })}`, { scroll: false }); })}>
            <SelectTrigger size="sm" aria-label="Team"><SelectValue /></SelectTrigger>
            <SelectContent>{choices.map(team => <SelectItem key={team} value={team}>{team}</SelectItem>)}</SelectContent>
          </Select>
        : readers.length > 1 ? `Shared by ${words.format(readers)}` : "For everyone in your team"}>{rows(team)}</Section>
      {assistants.map(part => <Section key={part.assistant.id} icon={<AssistantMark stone={part.assistant.stone} className="-mx-1 size-6" />} title={part.assistant.name} empty="Nothing here yet."
        detail={part.assistant.people.length > 1 ? `Shared by ${part.assistant.people.length}` : "Only you so far"}>{rows(part)}</Section>)}
      <Section icon={<Building2Icon />} title="Company" detail={me.role === "admin" ? "For everyone" : "Only admins change these"} empty="Nothing here yet.">{rows(company)}</Section>
    </div></div>}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      {on && (on === "add" ? <AddApp people={forApps} offers={offers} onDone={done} />
        : "app" in on ? <LookAtApp key={on.app.id} {...on} onDone={done} />
        : "read" in on
        ? <Look key={on.read.id} {...on} may={!on.read.fixed && people.find(each => each.owner === on.owner)!.may} onChange={write => show({ write, owner: on.owner, id: on.read.id })} onDone={done} />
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

type SectionProps = { icon: ReactNode; title: string; detail: ReactNode; empty: string; busy?: boolean; children: ReactNode[] };

/** The skills of one owner. While `busy`, its rows are about to make way for others. */
function Section({ icon, title, detail, empty, busy = false, children }: SectionProps) {
  const id = useId();
  return <section aria-labelledby={id} aria-busy={busy} className="group/part grid gap-1">
    <div className="flex min-h-8 items-center gap-2 [&>svg:not([data-stone])]:size-4 [&>svg:not([data-stone])]:text-muted-foreground">
      {icon}<h2 id={id} className="font-medium">{title}</h2>
      <div className="ml-auto flex min-w-0 items-center gap-2 text-sm text-muted-foreground">{detail}</div>
    </div>
    {children.length === 0
      ? <p className="border-t py-4 text-sm text-muted-foreground transition-opacity group-aria-busy/part:opacity-50">{empty}</p>
      : <ul className="divide-y border-t transition-opacity group-aria-busy/part:opacity-50">{children}</ul>}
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

const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");

/** Writes a new skill, or changes one. */
function Form({ write, owner, id, people, onDone }: { write: Partial<Written>; owner: Owner; id?: string; people: For[]; onDone: () => void }) {
  const [title, setTitle] = useState(write.title ?? "");
  const [always, setAlways] = useState(!!write.what && write.when === undefined);
  const [when, setWhen] = useState(write.when ?? "");
  const [what, setWhat] = useState(write.what ?? "");
  const [to, setTo] = useState(people.findIndex(each => sameOwner(each.owner, owner)));
  const { busy, error, run } = useWork();
  const ready = title.trim() && what.trim() && (always || when.trim());

  async function save() {
    const written = { title, what, ...!always && { when } };
    const chosen = people[to]!.owner;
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
        <Choices label="Who gets it?" value={to} onChange={setTo} choices={people.map(({ may, ...each }, index) => (
          { ...each, off: may ? undefined : index === people.length - 1 ? "Only an admin can do this." : "Only who can update its memory can do this." }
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

function Nothing({ onStart, onConnect }: { onStart: (written: Written) => void; onConnect?: () => void }) {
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
      {onConnect && <Button variant="outline" className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" onClick={onConnect}>
        <PlugIcon className="text-muted-foreground" />Connect an app, such as your calendar
      </Button>}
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
