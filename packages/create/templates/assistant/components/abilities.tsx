"use client";

import { ChevronDownIcon, EyeIcon, NetworkIcon } from "lucide-react";
import { useId } from "react";
import { useAssistant } from "@/components/assistant";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FieldError } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { assistant as name } from "@/lib/brand";
import type { Page } from "@/lib/pages";
import { useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

/** What a page does by itself: what its functions read, and whether it may wake the person's assistant. */
export function Abilities({ page: { id, runs, wakes, version, versions }, className }: { page: Page; className?: string }) {
  if (!runs.length) return null;
  const waking = runs.flatMap(({ wakes }) => wakes ?? []);
  const newest = !versions[0] || versions[0].version === version;
  return <section aria-label="What this page may do" className={cn("divide-y overflow-hidden rounded-xl bg-card shadow-raised", className)}>
    {runs.map(run => <Collapsible key={run.id}>
      <CollapsibleTrigger className="group/row flex w-full items-center gap-3 px-3.5 py-3 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
        <NetworkIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="text-sm font-medium">{run.reads.length ? `Reads ${list(run.reads.map(({ name }) => name))}` : run.title}</span>
          <span className="text-sm text-muted-foreground">At most every 5 seconds, {run.perPerson ? "for each person apart" : "for everyone together"}</span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/row:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent><div className="grid gap-3 px-3.5 pt-1.5 pb-4 text-sm">
        {run.reads.some(({ url }) => url) && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          {run.reads.map(({ name, url }) => url && <div key={name} className="contents"><dt className="text-muted-foreground">{name}</dt><dd className="font-mono text-[13px]/5 wrap-anywhere">{url}</dd></div>)}
        </dl>}
        <Code>{run.code}</Code>
      </div></CollapsibleContent>
    </Collapsible>)}
    {newest && waking.length > 0 && <Wakes page={id} on={wakes} waking={waking} />}
  </section>;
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
