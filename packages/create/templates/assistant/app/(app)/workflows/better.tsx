"use client";

import type { AgentWorkflow, AgentWorkflowDetails } from "@little-stack/littledb/agents/client";
import { WorkflowIcon } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import type { BetterVersion, Tried, Tries } from "@/lib/better-workflows";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";
import { betterWords, sentencesOf, workflowTitle } from "@/lib/workflows";
import { useLoaded } from "./use-loaded";

const address = "/api/better-workflows";

/** The better versions that wait for a yes. The page goes on without them while they load, or when LittleDB doesn't answer. */
export function useBetter() {
  const { again, ...loaded } = useLoaded(useCallback(() => send<BetterVersion[]>("GET", address), []));
  const all = loaded.state === "here" ? loaded.value : [];
  return { again, of: ({ name, hash }: AgentWorkflow) => all.find(({ workflow, from }) => workflow === name && from === hash) };
}

/** LittleDB looked at the runs of this workflow and has a better version. Nothing changes before a press on "Use it". */
export function Better({ better, workflow, onDone }: { better: BetterVersion; workflow: AgentWorkflowDetails; onDone: () => Promise<void> }) {
  const { id, changes, forOthers } = better;
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const { again: _, ...loaded } = useLoaded(useCallback(async () => forOthers ? undefined : await send<Tries>("GET", `${address}/${id}`), [id, forOthers]));
  const tries = loaded.state === "here" ? loaded.value : undefined;
  const decide = (use: boolean) => void run(async () => { await send("PATCH", `${address}/${id}`, { use }); setOpen(false); await onDone(); });
  const answers = <>
    <Button disabled={busy} onClick={() => decide(true)}>Use it</Button>
    {!open && <Button variant="outline" onClick={() => setOpen(true)}>See what changes</Button>}
    <Button variant="outline" disabled={busy} onClick={() => decide(false)}>Keep mine</Button>
  </>;
  return <section aria-label="A better version" className="flex gap-3.5 rounded-xl bg-card p-4 shadow-raised">
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-assistant-soft text-assistant"><WorkflowIcon className="size-4.5" /></span>
    <div className="grid min-w-0 flex-1 gap-3">
      <div className="grid gap-1.5">
        <h2 className="text-base font-medium">A better version is ready</h2>
        <Changes changes={changes} />
        <p className="text-sm text-pretty text-muted-foreground">{forOthers ? "Everyone who can run it gets it." : tries ? betterWords(tries) : "\u00a0"}</p>
      </div>
      {!open && <FieldError>{error}</FieldError>}
      <div className="flex flex-wrap gap-2">{answers}</div>
    </div>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent initialFocus={top} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>What changes in "{workflowTitle(workflow.id)}"</DialogTitle></DialogHeader>
      {/* It opens at its top, and not at the buttons below. */}
      <div ref={top} tabIndex={-1} className="grid gap-5 outline-none">
        <Changes changes={changes} />
        <Text title="What it does" was={workflow.description} is={better.description} />
        <Text title="Rules" was={workflow.policy} is={better.rules} />
        <Uses was={workflow.tools} is={better.tools} />
        {!!tries?.tries.length && <Part title="Your earlier conversations"><ul className="grid gap-3">{tries.tries.map(tried => <Try key={tried.id} tried={tried} />)}</ul></Part>}
      </div>
      <FieldError>{error}</FieldError>
      <DialogFooter className="sm:justify-start">{answers}</DialogFooter>
    </DialogContent></Dialog>
  </section>;
}

const Changes = ({ changes }: { changes: string[] }) => <ul className="grid list-disc gap-1 pl-4.5 text-[15px] text-pretty">{changes.map(change => <li key={change}>{change}</li>)}</ul>;

const Part = ({ title, children }: { title: string; children: ReactNode }) => <section className="grid gap-1.5"><h3 className="text-sm text-muted-foreground">{title}</h3>{children}</section>;

/** Only what is new in a text and what is gone. The whole text is on the page of the workflow. */
function Text({ title, was = "", is = "" }: { title: string; was?: string; is?: string }) {
  const [before, now] = [sentencesOf(was), sentencesOf(is)];
  const more = now.filter(sentence => !before.includes(sentence)), gone = before.filter(sentence => !now.includes(sentence));
  if (!more.length && !gone.length) return null;
  return <Part title={title}>
    {more.map(sentence => <p key={sentence} className="text-sm"><ins className="rounded-sm bg-assistant-soft box-decoration-clone px-1 py-0.5 no-underline">{sentence}</ins></p>)}
    {gone.map(sentence => <p key={sentence} className="text-sm text-muted-foreground"><del>{sentence}</del></p>)}
  </Part>;
}

/** A tool that it didn't use before is worth a look before the yes. */
function Uses({ was, is }: { was: readonly string[]; is: string[] }) {
  const more = is.filter(tool => !was.includes(tool)), less = was.filter(tool => !is.includes(tool));
  const names = (tools: string[]) => tools.map(workflowTitle).join(", ");
  if (!more.length && !less.length) return null;
  return <Part title="Tools"><p className="text-sm">{more.length > 0 && `Now also uses: ${names(more)}. `}{less.length > 0 && `No longer uses: ${names(less)}.`}</p></Part>;
}

function Try({ tried: { asked, before, after, state } }: { tried: Tried }) {
  return <li className="overflow-hidden rounded-xl border">
    <p className="line-clamp-3 border-b px-3.5 py-2.5 text-sm font-medium break-words">{asked}</p>
    <div className="grid sm:grid-cols-2 sm:divide-x max-sm:divide-y">
      <Answer title="Before">{before && <Markdown className="text-sm md:text-sm">{before}</Markdown>}</Answer>
      <Answer title="With the better version">{after ? <Markdown className="text-sm md:text-sm">{after}</Markdown>
        : <p className={cn("text-sm text-muted-foreground", state === "running" && "animate-pulse")}>{state === "running" ? "Answering" : "It did not finish."}</p>}</Answer>
    </div>
  </li>;
}

const Answer = ({ title, children }: { title: string; children: ReactNode }) => <div className="grid max-h-72 min-w-0 content-start gap-1 overflow-y-auto px-3.5 py-2.5"><h4 className="text-[13px] text-muted-foreground">{title}</h4>{children}</div>;
