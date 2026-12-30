"use client";

import type { AgentWorkflowRun, AgentWorkflowRunStep, AgentWorkflowStep } from "@little-stack/littledb/agents/client";
import { CalendarIcon, ChevronRightIcon, CircleAlertIcon, CodeIcon, GlobeIcon, LayersIcon, LoaderIcon, PackageIcon, ReceiptTextIcon, SparklesIcon, SplitIcon, UsersIcon, WrenchIcon } from "lucide-react";
import type { ReactNode } from "react";
import { closeBeside, showBeside, SidePanel } from "@/components/side-panel";
import { cn } from "@/lib/utils";
import { askedParts, didIn, insideOf, rowsOf, tookWords, workflowTitle } from "@/lib/workflows";
import { short, Value } from "../value";

type Look = [icon: typeof WrenchIcon, words: string];

/** What a step with one of the assistant's tools does. A tool that is not here goes by its own name. */
const tools: Record<string, Look> = {
  find_orders: [ReceiptTextIcon, "Looks through the orders"],
  stock_levels: [PackageIcon, "Checks the stock"],
  staff_directory: [UsersIcon, "Looks people up"],
  company_calendar: [CalendarIcon, "Reads the calendar"],
  search_web: [GlobeIcon, "Searches the web"],
  read_web_page: [GlobeIcon, "Reads a web page"],
};
const kinds: Record<string, Look> = {
  "ai.generate": [SparklesIcon, "The model works it out"],
  "code.run": [CodeIcon, "Runs code"],
  parallel: [LayersIcon, "Does several things at once"],
  decision: [SplitIcon, "Decides what comes next"],
};
const look = ({ uses, tool }: AgentWorkflowStep): Look => tool ? tools[tool] ?? [WrenchIcon, workflowTitle(tool)] : kinds[uses] ?? [WrenchIcon, workflowTitle(uses)];

type Props = { steps: readonly AgentWorkflowStep[]; run?: AgentWorkflowRun };

export function Steps({ steps, run, open }: Props & { open?: string }) {
  const rows = rowsOf(steps);
  const last = rows.at(-1)!;
  const widest = Math.max(...rows.map(row => row.length));
  return <section aria-label="Steps" className="@container -m-1 overflow-x-auto p-1"><div style={{ minWidth: `${widest * 6.5}rem` }}>
    {rows.map((row, at) => <div key={at}>
      {at > 0 && <Lines from={rows[at - 1]!.length} to={row.length} />}
      <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}>
        {row.map(step => <StepCard key={step.id} step={step} run={run} alone={row.length === 1} open={open === step.id} result={last.length === 1 && last[0] === step} />)}
      </div>
    </div>)}
  </div></section>;
}

function Lines({ from, to }: { from: number; to: number }) {
  const at = (index: number, count: number) => (index + 0.5) * 100 / count;
  const paths = Array.from({ length: from }, (_, a) => Array.from({ length: to }, (_, b) => `M${at(a, from)} 0C${at(a, from)} 14 ${at(b, to)} 10 ${at(b, to)} 24`)).flat();
  return <svg aria-hidden viewBox="0 0 100 24" preserveAspectRatio="none" className="h-6 w-full text-foreground/20">
    {paths.map(path => <path key={path} d={path} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />)}
  </svg>;
}

function StepCard({ step, run, alone, open, result }: { step: AgentWorkflowStep; run?: AgentWorkflowRun; alone: boolean; open: boolean; result: boolean }) {
  const [Icon, words] = look(step);
  const did = didIn(run, step);
  const model = step.uses === "ai.generate";
  const icon = <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", model ? "bg-assistant-soft text-assistant" : "bg-muted text-muted-foreground")}><Icon className="size-4" /></span>;
  const took = did && <span aria-hidden className="shrink-0 text-xs text-muted-foreground tabular-nums">{tookWords(did)}</span>;
  return <div className={cn("flex min-w-0 flex-col rounded-xl bg-card shadow-raised transition-shadow duration-150", open && "shadow-[0_0_0_1.5px_var(--assistant)]!", run && !did && "opacity-50")}>
    <button type="button" aria-expanded={open} onClick={() => open ? closeBeside() : showBeside("step", step.id)}
      className={cn("flex w-full gap-x-3 gap-y-2.5 rounded-xl p-3.5 text-left outline-none hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50", !alone && "flex-1 flex-col")}>
      {alone ? icon : <span className="flex w-full items-start justify-between gap-2">{icon}{took}</span>}
      <span className="grid min-w-0 flex-1 grid-cols-1 content-start gap-0.5">
        <span className="text-[15px] leading-5 font-medium break-words">{workflowTitle(step.id)}</span>
        <span className="text-[13px] text-muted-foreground">{words}</span>
        {run && <Outcome did={did} result={result} />}
      </span>
      {alone && took}
    </button>
    {/* On a phone the steps can be wider than the page. The result stays as wide as the page. */}
    {did?.status === "completed" && result && <div className="border-t"><div className="sticky left-0 max-w-[100cqw] p-3.5"><Value value={did.output} /></div></div>}
  </div>;
}

/** What a step came to, in one line. The result of the workflow has more room, under the step. */
function Outcome({ did, result }: { did?: AgentWorkflowRunStep; result: boolean }) {
  const line = "mt-1.5 flex items-center gap-1.5 text-sm";
  if (!did) return <span className={line}>Not reached</span>;
  if (did.status === "failed") return <span className={cn(line, "text-destructive")}><CircleAlertIcon className="size-3.5 shrink-0" />{did.error ?? "It failed."}</span>;
  if (did.status === "running") return <span className={cn(line, "text-assistant")}><LoaderIcon className="size-3.5 shrink-0 animate-spin" />Working</span>;
  if (did.status === "stopped") return <span className={line}>Stopped</span>;
  return result ? null : <span className="mt-1.5 line-clamp-3 text-sm">{short(did.output)}</span>;
}

/** One step beside the workflow: what it was asked, what it got and what it gave. */
export function StepPanel({ step, steps, run }: Props & { step: AgentWorkflowStep }) {
  const [, words] = look(step);
  const did = didIn(run, step);
  const inside = insideOf(run, step);
  const got = did?.input ?? (run ? undefined : fixedIn(step.input));
  const took = did && tookWords(did);
  return <SidePanel title={workflowTitle(step.id)} note={took ? `${words}, ${took}` : words}>
    <div className="grid gap-7 p-4 md:p-6">
      {step.prompt && <Part title="Asked to"><p className="rounded-xl bg-assistant-soft/60 px-3.5 py-2.5 text-[15px] break-words whitespace-pre-wrap">
        {askedParts(step.prompt).map(({ text, from }, at) => from ? <span key={at} className="rounded-md bg-background px-1.5 py-0.5 text-[13px] inset-ring inset-ring-border">{text}</span> : text)}
      </p></Part>}
      {(step.needs.length > 0 || hasParts(got)) && <Part title="Got">
        {step.needs.length > 0 && <ul className="flex flex-wrap gap-1.5">{step.needs.filter(need => steps.some(({ id }) => id === need)).map(need => <li key={need}>
          <button type="button" onClick={() => showBeside("step", need)} className="flex h-7 items-center gap-1 rounded-md bg-muted/50 pr-1.5 pl-2.5 text-[13px] inset-ring inset-ring-border outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">{workflowTitle(need)}<ChevronRightIcon className="size-3.5 text-muted-foreground" /></button>
        </li>)}</ul>}
        {hasParts(got) && <Value value={got} />}
      </Part>}
      {inside.length > 0 && <Part title="Did"><ul className="grid gap-4">{inside.map(each => <li key={each.path} className="grid gap-2 rounded-xl p-3.5 shadow-raised">
        <span className="flex items-baseline justify-between gap-2 text-sm"><span className="font-medium">{workflowTitle(each.id)}</span><span className="text-xs text-muted-foreground tabular-nums">{tookWords(each)}</span></span>
        <Gave did={each} />
      </li>)}</ul></Part>}
      {run && <Part title="Gave">{did ? <Gave did={did} /> : <p className="text-sm text-muted-foreground">This run did not get here.</p>}</Part>}
    </div>
  </SidePanel>;
}

/** Before a run, a step has only what is the same in every run. The rest stands in `{{ }}`. */
const fixedIn = (input: unknown) => typeof input === "object" && input !== null
  ? Object.fromEntries(Object.entries(input).filter(([, value]) => !JSON.stringify(value)?.includes("{{"))) : undefined;
const hasParts = (value: unknown) => typeof value === "object" ? value !== null && Object.keys(value).length > 0 : value !== undefined;

function Gave({ did }: { did: AgentWorkflowRunStep }) {
  if (did.status === "completed") return <Value value={did.output} />;
  return <p className={cn("text-sm", did.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{did.status === "failed" ? did.error : did.status === "running" ? "Working" : "Stopped"}</p>;
}

const Part = ({ title, children }: { title: string; children: ReactNode }) => <section className="grid min-w-0 gap-2.5"><h3 className="font-medium">{title}</h3>{children}</section>;
