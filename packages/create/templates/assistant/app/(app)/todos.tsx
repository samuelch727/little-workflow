"use client";

import { CheckIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";
import { Reveal } from "@/components/reveal";
import type { Entry } from "@/lib/entries";
import { cn } from "@/lib/utils";

/** How many todos of a long list are shown until somebody asks for the others. */
const most = 5;

const states = { done: "Done", now: "Doing this now", open: "To do" };

/** The assistant's to-do list for a longer job. It changes in place while the assistant goes through it. */
export function Todos({ entry: { todos }, still }: { entry: Extract<Entry, { kind: "todos" }>; still?: boolean }) {
  const [all, setAll] = useState(false);
  // A long list moves along: the last one that is done, the one it is at, and what comes next.
  const at = todos.findIndex(({ state }) => state !== "done");
  const from = Math.max(0, Math.min((at < 0 ? todos.length : at) - 1, todos.length - most));
  // For a single one more, a button would take the same place.
  const long = todos.length > most + 1;
  return <section aria-label="To-do list" className={cn("max-w-xl rounded-xl bg-muted/50 px-3.5 py-2.5 text-[15px]", !still && "arrive")}>
    <div role="list">
      {todos.map(({ text, state }, index) => <Reveal key={index} open={all || !long || index >= from && index < from + most}>
        <div role="listitem" className={cn("flex gap-3 py-1", !still && "arrive")}>
          <span role="img" aria-label={states[state]} className="swap h-[1lh] shrink-0 place-items-center">
            <span data-off={state !== "done" || undefined} className="grid size-4 place-items-center rounded-full bg-muted-foreground text-background"><CheckIcon className="size-2.5 stroke-4" /></span>
            <LoaderCircleIcon data-off={state !== "now" || undefined} className="size-4 animate-spin text-assistant" />
            <svg viewBox="0 0 16 16" data-off={state !== "open" || undefined} className="size-4 fill-none stroke-muted-foreground stroke-2 [stroke-dasharray:0_1] [stroke-linecap:round]"><circle cx="8" cy="8" r="6.5" pathLength="8" /></svg>
          </span>
          <span className="min-w-0"><span data-done={state === "done" || undefined} className="strike">{text}</span></span>
        </div>
      </Reveal>)}
    </div>
    {long && <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="my-1 ml-7 rounded-md text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
      {all ? "Show less" : `Show ${todos.length - most} more`}
    </button>}
  </section>;
}
