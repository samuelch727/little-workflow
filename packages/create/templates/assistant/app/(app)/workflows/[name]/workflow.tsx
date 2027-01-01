"use client";

import type { AgentWorkflowDetails, AgentWorkflowRun } from "@little-stack/littledb/agents/client";
import { ArrowLeftIcon, ChevronRightIcon, MoreHorizontalIcon, PlayIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { LoadingRows } from "@/components/loading-rows";
import { closeBeside, useBeside } from "@/components/side-panel";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { FieldError } from "@/components/ui/field";
import { isHelper } from "@/agents/assistant/helper-chat";
import { assistant as name } from "@/lib/brand";
import { momentWords } from "@/lib/dates";
import { useWork } from "@/lib/send";
import { askOwn } from "@/lib/places";
import { cn } from "@/lib/utils";
import { isWorkflowChat, sharingIn, tookWords, workflowTitle } from "@/lib/workflows";
import { Better, useBetter } from "../better";
import { Share, share } from "../share";
import { useLoaded } from "../use-loaded";
import { Value } from "../value";
import { Failed, NotOn, RunDot } from "../workflows";
import { StepPanel, Steps } from "./steps";

const title = (id: string) => <span className="flex min-w-0 items-center gap-1">
  <Button variant="ghost" size="icon" aria-label="All workflows" className="-ml-1 max-md:size-10" nativeButton={false} render={<Link href="/workflows" />}><ArrowLeftIcon /></Button>
  <span className="truncate">{workflowTitle(id)}</span>
</span>;

export function Workflow({ name }: { name: string }) {
  const { assistant, place } = useAssistant();
  const on = place.kind === "deployed";
  const { again, ...loaded } = useLoaded(useCallback(async () => on ? assistant.workflow(name) : undefined, [assistant, name, on]));
  const workflow = loaded.state === "here" ? loaded.value : undefined;
  const running = workflow?.runs[0]?.status === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(again, 3_000);
    return () => clearInterval(timer);
  }, [again, running]);
  if (workflow) return <Open workflow={workflow} onChanged={again} />;
  return <>
    <PageHeader title={title(name)} />
    {!on ? <NotOn /> : loaded.state === "loading" ? <LoadingRows /> : loaded.state === "failed" ? <Failed onAgain={again} /> : <Empty>
      <EmptyHeader><EmptyDescription className="text-base">This workflow is not here any more, or it is not shared with you.</EmptyDescription></EmptyHeader>
      <EmptyContent><Button variant="outline" nativeButton={false} render={<Link href="/workflows" />}>All workflows</Button></EmptyContent>
    </Empty>}
  </>;
}

function Open({ workflow, onChanged }: { workflow: AgentWorkflowDetails; onChanged: () => Promise<void> }) {
  const { id, description, policy, from, builtIn, runs } = workflow;
  const [picked, setPicked] = useState<string>();
  const beside = useBeside();
  const { of, again } = useBetter();
  const better = of(workflow);
  // The newest run that got through says the most about the steps.
  const run = runs.find(run => run.id === picked) ?? runs.find(({ status }) => status === "completed" || status === "running") ?? runs[0];
  const steps = run?.planned ?? workflow.steps ?? [];
  const step = beside?.kind === "step" ? steps.find(({ id }) => id === beside.id) : undefined;
  const say = (words: string) => ({ nativeButton: false, render: <Link href={askOwn(words)} /> });
  return <div className="flex min-h-0 flex-1">
    <div className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={title(id)} actions={<>
        {!from && <Share workflow={workflow} onChanged={onChanged} />}
        <Button {...say(`Run ${from ? "the" : "my"} workflow "${workflowTitle(id)}"`)}><PlayIcon />Run</Button>
        {!from && <Menu workflow={workflow} />}
      </>} />
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-4xl gap-8 px-4 py-6 md:px-6">
          <div className="grid max-w-2xl gap-2">
            <p className="text-[15px] text-pretty">{description}</p>
            <p className="text-sm text-muted-foreground">{builtIn ? `Comes with ${name}, for everyone` : from ? `From ${from.name ?? "somebody else"}` : `${name} made it for you`}</p>
            {better && <div className="my-2"><Better key={better.id} better={better} workflow={workflow} onDone={async () => { await Promise.all([onChanged(), again()]); }} /></div>}
            {/* Written for the model, so a person sees them when they ask. */}
            {policy && <Collapsible className="text-sm text-muted-foreground">
              <CollapsibleTrigger className="group flex items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">Rules<ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open:rotate-90" /></CollapsibleTrigger>
              <CollapsibleContent className="pt-2 text-pretty whitespace-pre-wrap">{policy}</CollapsibleContent>
            </Collapsible>}
          </div>
          <Newer workflow={workflow} onChanged={onChanged} />
          <div className="grid items-start gap-x-10 gap-y-8 @3xl:grid-cols-[minmax(0,1fr)_17rem]">
            <div className="grid min-w-0 gap-4">
              {steps.length ? <Steps steps={steps} run={run} open={step?.id} /> : <p className="text-sm text-muted-foreground">{builtIn ? "You see the steps here after your first run." : `${name} works out the steps on the first run.`}</p>}
              {run?.error && !run.steps.some(({ status }) => status === "failed") && <p role="alert" className="text-sm text-destructive">{run.error}</p>}
              {run && isGiven(run.input) && <section className="grid gap-2"><h2 className="px-1 text-sm text-muted-foreground">Started with</h2><div className="rounded-xl bg-card p-3.5 shadow-raised"><Value value={run.input} /></div></section>}
            </div>
            <div className="grid gap-4">
              {run && <Runs runs={runs} picked={run.id} onPick={setPicked} />}
              {!from && <Button variant="outline" className="justify-self-start" {...say(`Change my workflow "${workflowTitle(id)}": `)}>Ask {name} to change it</Button>}
            </div>
          </div>
        </div>
      </div>
    </div>
    {step && <StepPanel key={step.id} step={step} steps={steps} run={run} />}
  </div>;
}

const isGiven = (input: unknown) => typeof input === "object" && input !== null && Object.keys(input).length > 0;

/** The people who can run it keep the version they got. A change goes to them when its owner says so. */
function Newer({ workflow, onChanged }: { workflow: AgentWorkflowDetails; onChanged: () => Promise<void> }) {
  const { busy, error, run } = useWork();
  const { shared, revision } = workflow;
  if (!shared || shared.revision === revision) return null;
  return <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl bg-muted/60 px-4 py-3 text-sm">
    <p role={error ? "alert" : undefined} className="min-w-52 flex-1">{error ?? "You changed it. The others still run it as it was."}</p>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => { await share(workflow, sharingIn(workflow), shared.agents); await onChanged(); })}>Give them the change</Button>
  </div>;
}

function Runs({ runs, picked, onPick }: { runs: readonly AgentWorkflowRun[]; picked: string; onPick: (id: string) => void }) {
  return <section className="grid gap-2">
    <h2 className="px-1 text-sm text-muted-foreground">Your runs</h2>
    <ul className="divide-y overflow-hidden rounded-xl bg-card shadow-raised">
      {runs.map(run => <li key={run.id}><button type="button" aria-pressed={picked === run.id} onClick={() => { closeBeside(); onPick(run.id); }}
        className={cn("flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:bg-muted", picked === run.id && "bg-muted/70")}>
        <RunDot status={run.status} />
        <span className="grid min-w-0 flex-1 gap-0.5"><span className="truncate">{momentWords(run.startedAt)}</span><span className="truncate text-[13px] text-muted-foreground">{how(run)}</span></span>
        <span className="text-[13px] text-muted-foreground tabular-nums">{tookWords(run)}</span>
      </button></li>)}
    </ul>
  </section>;
}

function how({ status, chatId }: AgentWorkflowRun) {
  const where = isWorkflowChat(chatId) ? "Through another agent" : isHelper(chatId) ? "By a helper" : "In the chat";
  return { running: "Running now", completed: where, failed: "Failed", stopped: "Stopped" }[status];
}

function Menu({ workflow: { id, name: workflow, shared } }: { workflow: AgentWorkflowDetails }) {
  const { assistant } = useAssistant();
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);
  const { busy, error, run } = useWork();
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end"><DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>Delete</DropdownMenuItem></DropdownMenuContent>
    </DropdownMenu>
    <AlertDialog open={deleting} onOpenChange={setDeleting}><AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Delete "{workflowTitle(id)}"?</AlertDialogTitle>
        <AlertDialogDescription>{shared ? "It is gone after that, for everyone who can run it." : "It is gone after that."} What its runs wrote stays in the conversations.</AlertDialogDescription>
      </AlertDialogHeader>
      <FieldError>{error}</FieldError>
      <AlertDialogFooter>
        <AlertDialogCancel>Keep it</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(async () => { await assistant.deleteWorkflow(workflow); router.push("/workflows"); })}>Delete</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent></AlertDialog>
  </>;
}
