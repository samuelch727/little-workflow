import { Building2Icon, LockIcon, SparklesIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useOptimistic, useTransition, type ReactNode } from "react";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import type { Choice } from "@/components/choices";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Parts } from "@/lib/additions";
import { assistant as pebble } from "@/lib/brand";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";

// What the Skills page and the Apps page share: who has something, and who gets a new one.

const words = new Intl.ListFormat("en");

/** Who a skill or an app can be for, in words, with what this person has for them now. */
export type For<Part> = Omit<Choice, "off"> & { part: Part };

export const partsOf = <Part,>({ yours, team, assistants, company }: Parts<Part>): Part[] => [yours, team, ...assistants, company];

export function peopleOf<Part>({ yours, team, assistants, company, shown, readers }: Parts<Part>): For<Part>[] {
  return [
    { part: yours, label: "Only me", who: "Nobody else gets it.", icon: <LockIcon /> },
    { part: team, label: shown, who: `Everyone in ${words.format(readers.length ? readers : [shown])}.`, icon: <UsersIcon /> },
    ...assistants.map(part => {
      const { name, stone } = part.assistant;
      return { part, label: `Everyone who has ${name}`, who: `Only when they talk to ${name}.`, icon: <AssistantMark stone={stone} /> };
    }),
    { part: company, label: "Everyone", who: "The whole company.", icon: <Building2Icon /> },
  ];
}

export const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");

type PartListProps<Part> = { parts: Parts<Part>; page: "/skills" | "/apps"; rows: (part: Part) => ReactNode[]; children?: ReactNode };

/** One list for each owner: the person, a team, the assistants they share and the company. `children` goes above them. */
export function PartList<Part>({ parts, page, rows, children }: PartListProps<Part>) {
  const { yours, team, company, assistants, shown, choices, readers } = parts;
  const { me } = useAssistant();
  const router = useRouter();
  const [turning, turn] = useTransition();
  const [picked, pick] = useOptimistic(shown);
  return <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto grid w-full max-w-3xl gap-9 px-4 py-6">
    {children}
    <Section icon={<LockIcon />} title="Yours" detail="Not shown to anyone else">{rows(yours)}</Section>
    <Section key={shown} busy={turning} icon={<UsersIcon />} title={shown} detail={choices.length > 1
      ? <Select value={picked} onValueChange={to => turn(() => { pick(to!); router.replace(`${page}?${new URLSearchParams({ team: to! })}`, { scroll: false }); })}>
          <SelectTrigger size="sm" aria-label="Team"><SelectValue /></SelectTrigger>
          <SelectContent>{choices.map(team => <SelectItem key={team} value={team}>{team}</SelectItem>)}</SelectContent>
        </Select>
      : readers.length > 1 ? `Shared by ${words.format(readers)}` : "For everyone in your team"}>{rows(team)}</Section>
    {assistants.map(part => <Section key={part.assistant.id} icon={<AssistantMark stone={part.assistant.stone} className="-mx-1 size-6" />} title={part.assistant.name}
      detail={part.assistant.people.length > 1 ? `Shared by ${part.assistant.people.length}` : "Only you so far"}>{rows(part)}</Section>)}
    <Section icon={<Building2Icon />} title="Company" detail={me.role === "admin" ? "For everyone" : "Only admins change these"}>{rows(company)}</Section>
  </div></div>;
}

type SectionProps = { icon: ReactNode; title: string; detail: ReactNode; busy?: boolean; children: ReactNode[] };

/** What one owner has. While `busy`, its rows are about to make way for others. */
function Section({ icon, title, detail, busy = false, children }: SectionProps) {
  const id = useId();
  return <section aria-labelledby={id} aria-busy={busy} className="group/part grid gap-1">
    <div className="flex min-h-8 items-center gap-2 [&>svg:not([data-stone])]:size-4 [&>svg:not([data-stone])]:text-muted-foreground">
      {icon}<h2 id={id} className="font-medium">{title}</h2>
      <div className="ml-auto flex min-w-0 items-center gap-2 text-sm text-muted-foreground">{detail}</div>
    </div>
    {children.length === 0
      ? <p className="border-t py-4 text-sm text-muted-foreground transition-opacity group-aria-busy/part:opacity-50">Nothing here yet.</p>
      : <ul className="divide-y border-t transition-opacity group-aria-busy/part:opacity-50">{children}</ul>}
  </section>;
}

type LearnedProps = { id: string; title: string; /** What it is about, when that isn't in the title. */ about?: string; owner: Owner; who: string; onRead: () => void; onDone: () => void };

/** Something it learned from the chats. It waits for the yes of somebody who may give it. */
export function Learned({ id, title, about, owner, who, onRead, onDone }: LearnedProps) {
  const { busy, error, run } = useWork();
  return <section className="flex gap-3.5 rounded-2xl bg-card p-4 shadow-raised">
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-assistant-soft text-assistant"><SparklesIcon className="size-4.5" /></span>
    <div className="grid min-w-0 flex-1 gap-3">
      <div><p className="text-sm text-muted-foreground">{pebble} learned this{about && ` about ${about}`}{owner.kind === "person" ? " for you" : `. For: ${who}`}</p><h2 className="text-base font-medium">{title}</h2></div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <YesOrNo id={id} owner={owner} busy={busy} run={run} onDone={onDone}><Button variant="outline" onClick={onRead}>Read it</Button></YesOrNo>
      </div>
    </div>
  </section>;
}

type YesOrNoProps = { id: string; owner: Owner; busy: boolean; run: (work: () => Promise<void>) => Promise<void>; onDone: () => void; children?: ReactNode };

/** The answer to something that it learned. `children` goes between the two. */
export function YesOrNo({ id, owner, busy, run, onDone, children }: YesOrNoProps) {
  const answer = (method: "PATCH" | "DELETE", more?: object) => void run(async () => { await send(method, `/api/skills/${id}`, { owner, ...more }); onDone(); });
  return <>
    <Button disabled={busy} onClick={() => answer("PATCH", { use: true })}>Use it</Button>
    {children}
    <Button variant="ghost" disabled={busy} onClick={() => answer("DELETE")}>No, thanks</Button>
  </>;
}
