"use client";

import { BookmarkIcon, Building2Icon, ChevronDownIcon, LockIcon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useOptimistic, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { AssistantMark } from "@/components/assistant-mark";
import { Markdown } from "@/components/markdown";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { FieldError } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { assistant } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { Part, Remembered } from "@/lib/memory";
import type { Note } from "@/lib/notes";
import type { TeamNotes } from "@/lib/people";
import { send, useWork } from "@/lib/send";
import { askInMain } from "@/lib/topics";

const words = new Intl.ListFormat("en");

/** What the assistant remembers. An admin also gets a tab that says which team reads which notes. */
export function Memory({ memory }: { memory: Remembered | null }) {
  if (!memory) return <><PageHeader title="Memory" /><NotOn /></>;
  const { yours, team, company, teams } = memory;
  const page = [yours, team, company].some(({ notes }) => notes.length > 0) ? <Notes {...memory} /> : <Nothing />;
  if (!teams) return <><PageHeader title="Memory" />{page}</>;
  return <Tabs defaultValue="notes" className="min-h-0 flex-1 gap-0">
    <PageHeader title="Memory" actions={<TabsList><TabsTrigger value="notes" className="px-3">Notes</TabsTrigger><TabsTrigger value="teams" className="px-3">Teams</TabsTrigger></TabsList>} />
    <TabsContent value="notes" keepMounted tabIndex={-1} className="flex min-h-0 flex-col text-base data-hidden:hidden">{page}</TabsContent>
    <TabsContent value="teams" tabIndex={-1} className="min-h-0 overflow-y-auto"><Teams teams={teams} /></TabsContent>
  </Tabs>;
}

function Notes({ yours, team, company, shown, choices, teams }: Remembered) {
  const router = useRouter();
  const [turning, turn] = useTransition();
  const [picked, pick] = useOptimistic(shown);
  const readers = teams?.filter(({ notes }) => notes === shown).map(({ team }) => team) ?? [];
  return <div className="min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6">
      <Section icon={<LockIcon />} title="Yours" detail="Not shown to anyone else" empty={`Tell ${assistant} what to remember about you.`} part={yours} forget="Forget for good" />
      <Section key={shown} busy={turning} icon={<UsersIcon />} title={teams ? "Team" : shown} empty={`${shown} has no notes yet.`} part={team} forget="Forget for everyone" detail={choices.length > 1
        ? <>
            {!turning && readers.length > 1 && <span className="truncate">Read by {words.format(readers)}</span>}
            <Select value={picked} onValueChange={to => turn(() => { pick(to!); router.replace(`/memory?${new URLSearchParams({ team: to! })}`, { scroll: false }); })}>
              <SelectTrigger size="sm" aria-label="Team"><SelectValue /></SelectTrigger>
              <SelectContent>{choices.map(team => <SelectItem key={team} value={team}>{team}</SelectItem>)}</SelectContent>
            </Select>
          </>
        : "Shared with your team"} />
      <Section icon={<Building2Icon />} title="Company" empty="The company has no notes yet." part={company} forget="Forget for everyone"
        detail={company.notes.some(({ fixed }) => fixed) ? "From the project's files" : !company.forget && "Only admins change these"} />
    </div>
  </div>;
}

const few = 4;

type SectionProps = { icon: ReactNode; title: string; detail: ReactNode; empty: string; part: Part; forget: string; busy?: boolean };

/** One part of the notes. While `busy`, its rows are about to make way for others. */
function Section({ icon, title, detail, empty, part, forget, busy = false }: SectionProps) {
  const { notes } = part;
  const [all, setAll] = useState(false);
  const id = useId();
  return <section aria-labelledby={id} aria-busy={busy} className="group/part grid gap-1">
    <div className="flex min-h-8 items-center gap-2 [&>svg]:size-4 [&>svg]:text-muted-foreground">
      {icon}<h2 id={id} className="font-medium">{title}</h2>
      {detail && <div className="ml-auto flex min-w-0 items-center gap-2 text-sm text-muted-foreground">{detail}</div>}
    </div>
    {notes.length === 0
      ? <p className="border-t py-4 text-sm text-muted-foreground transition-opacity group-aria-busy/part:opacity-50">{empty}</p>
      : <ul tabIndex={-1} className="divide-y border-t transition-opacity outline-none group-aria-busy/part:opacity-50">
          {(all ? notes : notes.slice(0, few)).map(note => <Row key={note.id} note={note} part={part} forget={forget} />)}
        </ul>}
    {!all && notes.length > few && <Button variant="ghost" className="justify-self-start text-muted-foreground" onClick={event => { event.currentTarget.parentElement?.querySelector("ul")?.focus(); setAll(true); }}>Show all {notes.length}</Button>}
  </section>;
}

function Row({ note, part, forget }: { note: Note; part: Part; forget: string }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [forgetting, setForgetting] = useState(false);
  const [gone, setGone] = useState(false);
  const { id, line, text, changedAt, by, corrected, why, fixed } = note;
  const more = text !== line && text;
  const yours = part.forget && !fixed;
  const summary = <span className="grid min-w-0 flex-1 gap-1">
    <span className="font-medium">{line}</span>
    {!fixed && <span className="text-sm text-muted-foreground">{corrected ? "Corrected " : by && `${by}, `}<Day at={changedAt} inside={!!(corrected || by)} /></span>}
  </span>;
  if (gone) return null;
  if (!more && !why && !yours) return <li className="flex items-center gap-3 py-3">{summary}</li>;
  return <li><Collapsible>
    <div className="py-2">
      <CollapsibleTrigger className="group/row -mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        {summary}
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/row:rotate-180" />
      </CollapsibleTrigger>
    </div>
    <CollapsibleContent>
      <div className="grid gap-4 pt-1 pb-5">
        {more && <Markdown>{more}</Markdown>}
        {why && <p className="text-sm text-muted-foreground">{why}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {yours && <div className="flex flex-wrap gap-2">
          <Button variant="outline" nativeButton={false} render={<Link href={askInMain(`Change the note "${line}": `)} />}>Ask {assistant} to change it</Button>
          {forgetting
            ? <><Button variant="destructive" disabled={busy} onClick={event => {
                event.currentTarget.closest("ul")?.focus();
                void run(async () => { await send("DELETE", "/api/memory", { owner: part.owner, note: id }); setGone(true); router.refresh(); });
              }}>{forget}</Button><Button variant="ghost" autoFocus onClick={() => setForgetting(false)}>Keep it</Button></>
            : <Button variant="ghost" onClick={() => setForgetting(true)}>Forget</Button>}
        </div>}
      </div>
    </CollapsibleContent>
  </Collapsible></li>;
}

const never = () => () => {};

/** The server does not know the person's time zone, so the day is written once the page runs in the browser. */
function Day({ at, inside }: { at: string; inside: boolean }) {
  const here = useSyncExternalStore(never, () => true, () => false);
  return <time dateTime={at}>{!here ? "\u00a0" : inside ? inSentence(dayWords(at)) : dayWords(at)}</time>;
}

/** Everyone reads their own notes and the company's. The team's notes are the part an admin can point somewhere else. */
function Teams({ teams }: { teams: TeamNotes[] }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  // Stays when the dialog closes, so its words are there until it has faded out.
  const [change, setChange] = useState<{ team: TeamNotes; to: string }>();
  const sets = [...new Set(teams.flatMap(({ team, notes }) => [team, notes]))].sort();
  const labels = Object.fromEntries(sets.map(name => [name, `${name} notes`]));
  const count = change?.team.people.length ?? 0;
  return <div className="mx-auto grid w-full max-w-3xl gap-4 px-4 py-6">
    <p className="text-muted-foreground">Everyone reads their own notes and the company's. Each team also reads:</p>
    <Table>
      <TableHeader className="max-sm:sr-only"><TableRow><TableHead className="pl-0">Team</TableHead><TableHead>People</TableHead><TableHead className="w-44">Reads</TableHead></TableRow></TableHeader>
      <TableBody>
        {teams.map(each => {
          const names = each.people.map(name => name.split(" ")[0]!);
          const who = names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
          return <TableRow key={each.team}>
            <TableCell className="py-3 pl-0"><span className="font-medium">{each.team}</span><span className="block text-muted-foreground sm:hidden">{who}</span></TableCell>
            <TableCell className="text-muted-foreground max-sm:hidden">{who}</TableCell>
            <TableCell className="w-44 pr-0">
              <Select value={each.notes} onValueChange={to => { setChange({ team: each, to: to! }); setOpen(true); }} items={labels}>
                <SelectTrigger className="w-full" aria-label={`${each.team} reads`}><SelectValue /></SelectTrigger>
                <SelectContent>{sets.map(name => <SelectItem key={name} value={name}>{labels[name]}</SelectItem>)}</SelectContent>
              </Select>
            </TableCell>
          </TableRow>;
        })}
      </TableBody>
    </Table>
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent>
        {change && <>
          <AlertDialogHeader>
            <AlertDialogTitle>{change.team.team} will read the {labels[change.to]}</AlertDialogTitle>
            <AlertDialogDescription>{count === 0 ? `Nobody in ${change.team.team} has a conversation yet.`
              : `${count === 1 ? "1 person starts" : `${count} people start`} a new conversation with ${assistant}. The one they have now stays, to read.`}</AlertDialogDescription>
          </AlertDialogHeader>
          <FieldError>{error}</FieldError>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => void run(async () => {
              await send("PATCH", "/api/team-notes", { team: change.team.team, notes: change.to });
              setOpen(false);
              router.refresh();
            })}>Change</AlertDialogAction>
          </AlertDialogFooter>
        </>}
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark presence="idle" className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Nothing remembered yet</EmptyTitle>
      <EmptyDescription className="text-base">Tell {assistant} in the chat, for example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {["Remember that I like short answers.", "Remember for my team that we ship on Tuesdays."].map(text =>
        <Button key={text} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askInMain(text)} />}><BookmarkIcon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}

/** Only a developer sees this, while the app has no key with the Memory permission. */
function NotOn() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Memory is not shown yet</EmptyTitle>
      <EmptyDescription className="text-base">{assistant} remembers, but this app cannot open its notes. Turn on Memory for the app's key in LittleDB. The README has the steps.</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}
