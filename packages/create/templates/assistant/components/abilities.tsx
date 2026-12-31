"use client";

import { ChevronDownIcon, ClockIcon, EyeIcon, NetworkIcon, UserRoundIcon } from "lucide-react";
import { useId } from "react";
import { useAssistant } from "@/components/assistant";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FieldError } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { useInBrowser } from "@/hooks/use-in-browser";
import { assistant as name } from "@/lib/brand";
import { inSentence, momentWords, scheduleWords, sizeWords } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

/** What a page does by itself: what its functions read, and whether it may wake the person's assistant. */
export function Abilities({ page, className }: { page: Page; className?: string }) {
  const { id, runs, wakes, version, versions } = page;
  if (!runs.length) return null;
  const waking = runs.flatMap(({ wakes }) => wakes ?? []);
  const newest = !versions[0] || versions[0].version === version;
  return <section aria-label="What this page may do" className={cn("divide-y overflow-hidden rounded-xl bg-card shadow-raised", className)}>
    {runs.map(run => { const Icon = run.knows ? UserRoundIcon : NetworkIcon; return <Collapsible key={run.id}>
      <CollapsibleTrigger className="group/row flex w-full items-center gap-3 px-3.5 py-3 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="text-sm font-medium">{run.reads.length ? `Reads ${list(run.reads.map(({ name }) => name))}` : run.title}</span>
          <span className="text-sm text-muted-foreground">{run.knows ? "Knows who looks at it" : `At most every 5 seconds, for ${run.perPerson ? "each person apart" : "everyone together"}`}</span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/row:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent><div className="grid gap-3 px-3.5 pt-1.5 pb-4 text-sm">
        {run.reads.some(({ url }) => url) && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          {run.reads.map(({ name, url }) => url && <div key={name} className="contents"><dt className="text-muted-foreground">{name}</dt><dd className="font-mono text-[13px]/5 wrap-anywhere">{url}</dd></div>)}
        </dl>}
        {run.knows && <p className="text-muted-foreground">It gets your name, email, team and role from your sign-in, and runs for each person apart.</p>}
        {run.stored !== undefined && <p className="text-muted-foreground">Keeps {sizeWords(run.stored)} in a database of its own.</p>}
        {run.code === undefined ? <p className="text-muted-foreground">Only the person who made it can see its code.</p> : <Code>{run.code}</Code>}
      </div></CollapsibleContent>
    </Collapsible>; })}
    {newest && runs.some(({ schedule }) => schedule) && <Schedules page={page} />}
    {newest && waking.length > 0 && <Wakes page={id} on={wakes} waking={waking} />}
  </section>;
}

/** What the page does while nobody has it open. That costs nothing of the assistant, so it is on until its owner stops it. */
function Schedules({ page: { id, runs, owner, paused: before } }: { page: Page }) {
  const { assistant, state } = useAssistant();
  const { busy, error, run } = useWork();
  const field = useId();
  const here = useInBrowser();
  const on = !(state.planned.find(({ page }) => page === id)?.paused ?? before);
  const planned = runs.flatMap(({ planned }) => planned ?? []).sort((a, b) => b.at.localeCompare(a.at));
  const failed = planned.find(({ error }) => error)?.error;
  const words = `Runs ${list([...new Set(runs.flatMap(({ schedule }) => schedule ? scheduleWords(schedule) : []))].map(words => words.charAt(0).toLowerCase() + words.slice(1)))}`;
  if (!here) return null;
  return <div className="px-3.5 py-3">
    <label htmlFor={field} className={cn("flex items-center gap-3", owner.me && "cursor-pointer")}>
      <ClockIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-sm font-medium">{words}</span>
        <span className="text-sm text-muted-foreground">{on ? "Also when nobody has it open." : "Paused."}{planned[0] && ` Last run ${inSentence(momentWords(planned[0].at))}.`}</span>
        {on && failed && <span className="text-sm text-destructive">The last run failed: {failed}</span>}
      </span>
      {owner.me && <Switch id={field} aria-label={words} checked={on} disabled={busy} onCheckedChange={on => void run(() => assistant.letRun(id, on))} />}
    </label>
    <FieldError className="pt-2">{error}</FieldError>
  </div>;
}

/** Off until the person wants it. `on` is how it was when the page came, and the assistant knows how it is now. */
function Wakes({ page, on: before, waking }: { page: string; on: boolean; waking: { when: string; rule: string }[] }) {
  const { assistant, state } = useAssistant();
  const { busy, error, run } = useWork();
  const field = useId();
  const on = state.wakes.find(each => each.page === page)?.on ?? before;
  const words = `Wakes ${name} when ${list(waking.map(({ when }) => when), "or")}`;
  return <div className="px-3.5 py-3">
    <label htmlFor={field} className="flex cursor-pointer items-center gap-3">
      <EyeIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-sm font-medium">{words}</span>
        <span className="text-sm text-muted-foreground">{waking.map(({ rule }) => `${rule.replace(/\.$/u, "")}. `)}At most once an hour.</span>
      </span>
      <Switch id={field} aria-label={words} checked={on} disabled={busy} onCheckedChange={on => void run(() => assistant.letWake(page, on))} />
    </label>
    <FieldError className="pt-2">{error}</FieldError>
  </div>;
}

/** A function, as the assistant wrote it. */
export const Code = ({ children }: { children: string }) =>
  <pre tabIndex={0} className="max-h-80 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-xs/5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"><code>{children.trim()}</code></pre>;

const list = (names: string[], word = "and") => names.length > 1 ? `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}` : names[0] ?? "";
