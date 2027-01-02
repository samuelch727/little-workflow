"use client";

import { Menu } from "@base-ui/react/menu";
import { ChevronRightIcon, ClockIcon, EyeIcon, NetworkIcon, PencilLineIcon, UserRoundIcon, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { useRef, type ReactNode } from "react";
import { useAssistant } from "@/components/assistant";
import { Notifies } from "@/components/notices";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuGroup, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { assistant as name } from "@/lib/brand";
import { inSentence, momentWords, scheduleWords, sizeWords } from "@/lib/dates";
import type { Runs } from "@/lib/functions";
import type { Page } from "@/lib/pages";
import { useWork } from "@/lib/send";

/** What a page does by itself, in its menu: when it runs, whether it may wake the person's assistant, and what its functions read. */
export function Abilities({ page, onOpen }: { page: Page; onOpen: (run: Runs) => void }) {
  if (!page.runs.length) return null;
  return <DropdownMenuGroup aria-label="What this page may do">
    {isNewest(page) && <><Schedules page={page} /><Wakes page={page} /><Notifies page={page} /></>}
    {page.runs.map(run => <DropdownMenuItem key={run.id} className={row} onClick={() => onOpen(run)}>
      <Words icon={run.saves ? PencilLineIcon : run.knows ? UserRoundIcon : NetworkIcon} title={titleOf(run)}>{run.saves || run.reads.length && !run.knows ? run.title : limitOf(run)}</Words>
      <ChevronRightIcon className="ml-1.5 text-muted-foreground" />
    </DropdownMenuItem>)}
  </DropdownMenuGroup>;
}

/** Everything about one of its functions, with the code. */
export function Ability({ run, open, onOpenChange }: { run?: Runs; open: boolean; onOpenChange: (open: boolean) => void }) {
  // Else the code would begin with the focus, and its ring.
  const box = useRef<HTMLDivElement>(null);
  return <Dialog open={open} onOpenChange={onOpenChange}>
    {run && <DialogContent ref={box} initialFocus={box} className="max-h-[calc(100%-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
      <DialogHeader className="pr-8"><DialogTitle className="leading-snug">{titleOf(run)}</DialogTitle><DialogDescription>{run.saves ? "Everyone who can open the page can save in it, with their name, email, team and role." : limitOf(run)}</DialogDescription></DialogHeader>
      {run.reads.some(({ url }) => url) && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        {run.reads.map(({ name, url }) => url && <div key={name} className="contents"><dt className="text-muted-foreground">{name}</dt><dd className="font-mono text-[13px]/5 wrap-anywhere">{url}</dd></div>)}
      </dl>}
      {run.knows && <p className="text-muted-foreground">It gets your name, email, team and role from your sign-in, and runs for each person apart.</p>}
      {run.stored !== undefined && <p className="text-muted-foreground">Keeps {run.stored === null ? "what people enter" : sizeWords(run.stored)} in {run.store ? <>the database <Link href={`/databases/${run.store.id}`} className="underline underline-offset-4 hover:text-foreground">{run.store.name}</Link></> : "a database"}.</p>}
      {run.code === undefined ? <p className="text-muted-foreground">Only the person who made it can see its code.</p> : <Code>{run.code}</Code>}
    </DialogContent>}
  </Dialog>;
}

export const isNewest = ({ version, versions }: Page) => !versions[0] || versions[0].version === version;
const titleOf = ({ reads, saves, title }: Runs) => reads.length || saves ? sentence([...reads.length ? [`reads ${list(reads.map(({ name }) => name))}`] : [], ...saves ? ["saves what people enter"] : []].join(" and ")) : title;
const limitOf = ({ knows, perPerson }: Runs) => knows ? "Knows who looks at it" : `At most every 5 seconds, for ${perPerson ? "each person apart" : "everyone together"}`;

/** What the page does while nobody has it open. The assistant knows whether that is on now, and the page how it was when it came. */
export function useSchedule(page: Page) {
  const { state } = useAssistant();
  const { id, runs, paused } = page;
  const schedules = isNewest(page) ? runs.flatMap(({ schedule }) => schedule ?? []) : [];
  const on = schedules.length > 0 && !(state.planned.find(({ page }) => page === id)?.paused ?? paused);
  const planned = runs.flatMap(({ planned }) => planned ?? []).sort((a, b) => b.at.localeCompare(a.at));
  return { schedules, on, last: planned[0]?.at, failed: on ? planned.find(({ error }) => error)?.error : undefined };
}

/** That costs nothing of the assistant, so it is on until the page's owner stops it. */
function Schedules({ page }: { page: Page }) {
  const { assistant } = useAssistant();
  const { schedules, on, last, failed } = useSchedule(page);
  if (!schedules.length) return null;
  const words = <Words icon={ClockIcon} title={`Runs ${list([...new Set(schedules.map(scheduleWords))].map(words => words.charAt(0).toLowerCase() + words.slice(1)))}`} problem={failed && `The last run failed: ${failed}`}>
    {on ? "Also when nobody has it open." : "Paused."}{last && ` Last run ${inSentence(momentWords(last))}.`}
  </Words>;
  if (!page.owner.me) return <DropdownMenuItem disabled className={`${row} data-disabled:opacity-100`}>{words}</DropdownMenuItem>;
  return <SwitchItem on={on} onChange={on => assistant.letRun(page.id, on)}>{words}</SwitchItem>;
}

/** Off until the person wants it. */
function Wakes({ page: { id, runs, wakes } }: { page: Page }) {
  const { assistant, state } = useAssistant();
  const waking = runs.flatMap(({ wakes }) => wakes ?? []);
  if (!waking.length) return null;
  return <SwitchItem on={state.wakes.find(({ page }) => page === id)?.on ?? wakes} onChange={on => assistant.letWake(id, on)}>
    <Words icon={EyeIcon} title={`Wakes ${name} when ${list(waking.map(({ when }) => when), "or")}`}>{waking.map(({ rule }) => `${rule.replace(/\.$/u, "")}. `)}At most once an hour.</Words>
  </SwitchItem>;
}

export const row = "gap-1.5 px-1.5 py-2";

/** One line of the menu, in words. */
export function Words({ icon: Icon, title, problem, children }: { icon: LucideIcon; title: string; problem?: string; children: ReactNode }) {
  return <>
    <Icon className="mt-0.5 self-start text-muted-foreground" />
    <span className="grid min-w-0 flex-1 gap-0.5">
      <span className="font-medium">{title}</span>
      <span className="text-muted-foreground">{children}</span>
      {problem && <span className="wrap-anywhere text-destructive">{problem}</span>}
    </span>
  </>;
}

/** A line of the menu that switches something. The menu stays open, so the person sees that it did. */
export function SwitchItem({ on, off, onChange, children }: { on: boolean; /** Nobody can switch it here. */ off?: boolean; onChange: (on: boolean) => Promise<void>; children: ReactNode }) {
  const { busy, error, run } = useWork();
  return <>
    <Menu.CheckboxItem checked={on} disabled={busy || off} onCheckedChange={on => void run(() => onChange(on))}
      className={`flex cursor-default items-center rounded-md text-sm outline-hidden select-none focus:bg-accent [&_svg]:size-4 [&_svg]:shrink-0 ${row}`}>
      {children}
      {/* Only the look of a switch: the whole line is what is pressed. */}
      <span inert className="ml-1.5 flex"><Switch checked={on} disabled={busy || off} /></span>
    </Menu.CheckboxItem>
    <FieldError className="px-1.5 pb-2">{error}</FieldError>
  </>;
}

/** A function, as the assistant wrote it. */
export const Code = ({ children }: { children: string }) =>
  <pre tabIndex={0} className="max-h-80 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-xs/5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"><code>{children.trim()}</code></pre>;

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
export const list = (names: string[], word = "and") => names.length > 1 ? `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}` : names[0] ?? "";
