"use client";

import type { AgentWorkflow } from "@little-stack/littledb/agents/client";
import { BotIcon, ChevronRightIcon, WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { LoadingRows } from "@/components/loading-rows";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { assistant as name } from "@/lib/brand";
import { examples } from "@/lib/company";
import { inSentence, momentWords } from "@/lib/dates";
import { askOwn } from "@/lib/places";
import { cn } from "@/lib/utils";
import { workflowPage, workflowTitle } from "@/lib/workflows";
import { useBetter } from "./better";
import { useLoaded } from "./use-loaded";
import { whoCanRun } from "./share";

export function Workflows() {
  const { place } = useAssistant();
  return <>
    <PageHeader title="Workflows" />
    {place.kind === "deployed" ? <List /> : <NotOn />}
  </>;
}

function List() {
  const { assistant } = useAssistant();
  const { again, ...loaded } = useLoaded(assistant.workflows);
  const better = useBetter();
  if (loaded.state === "loading") return <LoadingRows />;
  if (loaded.state === "failed") return <Failed onAgain={again} />;
  const groups = [
    ["Yours", loaded.value.filter(({ from }) => !from)],
    ["Shared with you", loaded.value.filter(({ from, builtIn }) => from && !builtIn)],
    [`Comes with ${name}`, loaded.value.filter(({ builtIn }) => builtIn)],
  ] as const;
  if (!loaded.value.length) return <Nothing />;
  return <div className="min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto grid w-full max-w-3xl gap-8 px-4 py-6">
      {groups.filter(([, workflows]) => workflows.length).map(([title, workflows]) => <section key={title} className="grid gap-2">
        <h2 className="px-1 text-sm text-muted-foreground">{title}</h2>
        <ul className="divide-y overflow-hidden rounded-xl bg-card shadow-raised">{workflows.map(workflow => <Row key={workflow.name} workflow={workflow} better={!!better.of(workflow)} />)}</ul>
      </section>)}
    </div>
  </div>;
}

function Row({ workflow, better }: { workflow: AgentWorkflow; better: boolean }) {
  const { me } = useAssistant();
  const { id, description, from, builtIn, shared, lastRun } = workflow;
  const { icon: Icon, label } = whoCanRun(workflow, me.team);
  return <li><Link href={workflowPage(workflow.name)} className="flex items-center gap-4 px-4 py-3.5 outline-none hover:bg-muted/50 focus-visible:bg-muted">
    <span className="grid min-w-0 flex-1 gap-1">
      <span className="flex flex-wrap items-center gap-2 font-medium">{workflowTitle(id)}{better && <Badge className="bg-assistant-soft text-assistant">Better version</Badge>}</span>
      <span className="line-clamp-2 text-sm text-pretty text-muted-foreground">{description}</span>
      <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        <span className="flex items-center gap-1.5">{from && !builtIn ? `From ${from.name ?? "somebody else"}` : <><Icon className="size-3.5" />{label}</>}</span>
        {!!shared?.agents.length && <span className="flex items-center gap-1.5"><BotIcon className="size-3.5" />{shared.agents.length === 1 ? "1 agent" : `${shared.agents.length} agents`}</span>}
        {lastRun && <span className="flex items-center gap-1.5"><RunDot status={lastRun.status} />{ran[lastRun.status]} {inSentence(momentWords(lastRun.at))}</span>}
      </span>
    </span>
    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
  </Link></li>;
}

const ran = { running: "Running since", completed: "Ran", failed: "Failed", stopped: "Stopped" };

export function RunDot({ status }: { status: keyof typeof ran }) {
  return <span className={cn("size-2 shrink-0 rounded-full", status === "failed" ? "bg-destructive" : status === "running" ? "animate-pulse bg-assistant" : "bg-muted-foreground/45")} />;
}

export function Failed({ onAgain }: { onAgain: () => void }) {
  return <Empty>
    <EmptyHeader><EmptyDescription role="alert" className="text-base">LittleDB did not answer.</EmptyDescription></EmptyHeader>
    <EmptyContent><Button variant="outline" onClick={onAgain}>Try again</Button></EmptyContent>
  </Empty>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">No workflows yet</EmptyTitle>
      <EmptyDescription className="text-base">Ask {name} to make one of a job that comes back, for example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {examples.workflows.map(text =>
        <Button key={text} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askOwn(text)} />}><WorkflowIcon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}

/** Only a developer sees this, before the assistant is in LittleDB. */
export function NotOn() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Not on this computer</EmptyTitle>
      <EmptyDescription className="text-base">{name} can make workflows here. You see what is inside them once {name} runs in LittleDB. The README says how.</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}
