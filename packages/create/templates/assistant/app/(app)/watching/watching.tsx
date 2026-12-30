"use client";

import type { AgentTrigger, AgentTriggerCheck } from "@little-stack/littledb/agents/client";
import { ChevronDownIcon, EyeIcon, LayoutGridIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { LoadingRows } from "@/components/loading-rows";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Switch } from "@/components/ui/switch";
import { WeekDots } from "@/components/week-dots";
import { isClosed, whoIs, whoseChat } from "@/lib/assistant";
import { assistant as ownName } from "@/lib/brand";
import { inSentence, momentWords, scheduleWords, whenWords } from "@/lib/dates";
import { askOwn, assistantPage, chatPage, own } from "@/lib/places";
import { useWork } from "@/lib/send";
import type { Planned } from "@/lib/pages";
import { cn } from "@/lib/utils";
import type { Wake } from "@/lib/wakes";

export function Watching() {
  const { state, place } = useAssistant();
  // A reminder that has gone off is over. It stays in the conversation, and not here.
  const watches = state.watches.filter(({ status }) => status !== "disarmed");
  return <>
    <PageHeader title="Watching" />
    {state.watching === false || place.kind === "none" ? <NotOn />
      : state.watching === undefined ? <LoadingRows />
        : watches.length + state.wakes.length + state.planned.length === 0 ? <Nothing />
          : <div className="min-h-0 flex-1 overflow-y-auto">
            <ul tabIndex={-1} className="mx-auto w-full max-w-3xl divide-y px-4 py-2 outline-none">
              {watches.map(watch => <Row key={watch.id} watch={watch} />)}
              {state.wakes.map(wake => <WakeRow key={wake.page} wake={wake} />)}
              {state.planned.map(planned => <PlannedRow key={planned.page} planned={planned} />)}
            </ul>
          </div>}
  </>;
}

const results = { quiet: "Nothing new", fired: "Wrote to you", failed: "Failed" };

function Row({ watch }: { watch: AgentTrigger }) {
  const { assistant, state } = useAssistant();
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [checks, setChecks] = useState<readonly AgentTriggerCheck[]>();
  const { id, status, when, days, lastCheck, skippedUntil, chatId } = watch;
  const title = watch.description ?? id;
  const stopped = status === "failed" || status === "suspended";
  const { id: whose, name, shared, stone } = whoIs(state, whoseChat(chatId ?? "")) ?? whoIs(state, own)!;
  // It answers where it was set, also when the person can no longer write there.
  const earlier = chatId !== null && isClosed(state, chatId) && state.chats.some(chat => chat.id === chatId);

  useEffect(() => {
    if (open) assistant.watch(id).then(({ checks }) => setChecks(checks), () => {});
  }, [assistant, id, open, lastCheck?.at]);

  const change = (what: "pause" | "resume" | "remove") => run(() => assistant.changeWatch(id, what));
  return <li><Collapsible open={open} onOpenChange={setOpen}>
    <div className="flex items-center gap-3 py-3">
      <CollapsibleTrigger className="group/row -my-1 -ml-2 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className={cn("font-medium", status !== "armed" && "text-muted-foreground")}>{title}</span>
            {stopped && <Badge variant="destructive">Stopped</Badge>}
          </span>
          {shared && <span className="flex items-center gap-1.5 text-sm text-muted-foreground"><AssistantMark stone={stone} className="size-4" />{name}</span>}
          <span className="text-sm text-muted-foreground">{status === "paused" ? "Paused" : status === "pending" ? "Waiting for approval"
            : skippedUntil ? `Skipped until ${inSentence(momentWords(skippedUntil))}, at the spending limit` : whenWords(when)}</span>
          <WeekDots days={days} className="mt-1 group-data-panel-open/row:hidden sm:hidden" />
        </span>
        <WeekDots days={days} className="mx-2 group-data-panel-open/row:hidden max-sm:hidden" />
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/row:rotate-180" />
      </CollapsibleTrigger>
      <Switch aria-label={`Watch: ${title}`} checked={status === "armed"} disabled={busy || status !== "armed" && status !== "paused"} onCheckedChange={on => void change(on ? "resume" : "pause")} />
    </div>
    {error && <p role="alert" className="pb-3 text-sm text-destructive">{error}</p>}
    <CollapsibleContent>
      <div className="grid gap-5 pt-3 pb-6">
        <WeekDots days={days} labels className="rounded-lg bg-muted/50 py-3" />
        {!!checks?.length && <ul className="grid gap-2.5 text-sm">
          {checks.map(({ at, result }) => <li key={at} className="flex items-center gap-3">
            <span className={cn("mx-0.5 size-2 rounded-full", result === "fired" ? "bg-signal" : result === "failed" ? "bg-destructive" : "bg-muted-foreground/45")} />
            <span className={cn(result === "quiet" && "text-muted-foreground")}>{result === "fired" ? <Link href={chatId ? chatPage(chatId) : assistantPage()} className="underline underline-offset-4">{results.fired}</Link> : results[result]}</span>
            <time dateTime={at} className="ml-auto text-muted-foreground tabular-nums">{momentWords(at)}</time>
          </li>)}
        </ul>}
        {earlier && <p className="text-sm text-muted-foreground">It answers in <Link href={chatPage(chatId)} className="text-foreground underline underline-offset-4">an earlier conversation</Link>. To move it, ask {name} to set it again, then remove this one.</p>}
        <div className="flex flex-wrap gap-2">
          {stopped
            ? <Button onClick={() => router.push(assistantPage(whose, `"${title}" stopped working. Can you fix it?`))}>Ask {name} to fix it</Button>
            : <Button variant="outline" onClick={() => router.push(assistantPage(whose, `Change "${title}": `))}>Ask {name} to change it</Button>}
          {removing
            ? <><Button variant="destructive" disabled={busy} onClick={event => { event.currentTarget.closest("ul")?.focus(); void change("remove"); }}>Remove for good</Button><Button variant="ghost" autoFocus onClick={() => setRemoving(false)}>Keep it</Button></>
            : <Button variant="ghost" onClick={() => setRemoving(true)}>Remove</Button>}
        </div>
      </div>
    </CollapsibleContent>
  </Collapsible></li>;
}

/** A page that may wake the assistant. */
function WakeRow({ wake: { page, title, when, on } }: { wake: Wake }) {
  const { assistant } = useAssistant();
  return <PageRow page={page} words={when.charAt(0).toUpperCase() + when.slice(1)} about={`From the page ${title}`} on={on} onChange={on => assistant.letWake(page, on)} />;
}

/** A page that does something by itself. */
function PlannedRow({ planned: { page, title, schedules, paused, error } }: { planned: Planned }) {
  const { assistant } = useAssistant();
  return <PageRow page={page} words={title} about={[...new Set(schedules.map(scheduleWords))].join(", ")} on={!paused} onChange={on => assistant.letRun(page, on)}>
    {error && !paused && <Badge variant="destructive">Failed</Badge>}
  </PageRow>;
}

/** It is switched on under the page, and has everything else there. */
function PageRow({ page, words, about, on, onChange, children }: { page: string; words: string; about: string; on: boolean; onChange: (on: boolean) => Promise<void>; children?: ReactNode }) {
  const { busy, error, run } = useWork();
  return <li>
    <div className="flex items-center gap-3 py-3">
      <Link href={`/pages/${page}`} className="-my-1 -ml-2 grid min-w-0 flex-1 gap-1 rounded-lg px-2 py-1 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><span className={cn("font-medium", !on && "text-muted-foreground")}>{words}</span>{children}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground"><LayoutGridIcon className="size-3.5 shrink-0" /><span className="truncate">{on ? about : "Paused"}</span></span>
      </Link>
      <Switch aria-label={`Watch: ${words}`} checked={on} disabled={busy} onCheckedChange={on => void run(() => onChange(on))} />
    </div>
    {error && <p role="alert" className="pb-3 text-sm text-destructive">{error}</p>}
  </li>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark presence="watching" className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Nothing to watch yet</EmptyTitle>
      <EmptyDescription className="text-base">Ask {ownName} in the chat, for example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {["Tell me when any bike drops below 5 in stock.", "Remind me in 1 hour to call Velo Parts."].map(text =>
        <Button key={text} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askOwn(text)} />}><EyeIcon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}

/** Only a developer sees this, while the assistant cannot set triggers. */
function NotOn() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Watching is off</EmptyTitle>
      <EmptyDescription className="text-base">This assistant cannot set triggers yet. The README says how to turn them on.</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}
