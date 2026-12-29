"use client";

import { ChevronRightIcon } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { Markdown } from "@/components/markdown";
import { Reveal } from "@/components/reveal";
import type { Entry } from "@/lib/entries";
import { cn } from "@/lib/utils";

// What the assistant thinks before it answers, and between two things it does. While it thinks, its newest lines run
// under the word "Thinking". Then they fold into "Thought for 4s". A click shows all of it, at any time.

type Thought = Extract<Entry, { kind: "thought" }>;

type LabelProps = {
  thought: Thought;
  open: boolean;
  onOpen: (open: boolean) => void;
  /** Stands beside the word while it thinks. */
  mark?: ReactNode;
  className?: string;
};

/** It stands among the labels of what the assistant did. */
export function ThoughtLabel({ thought: { id, text, now }, open, onOpen, mark, className }: LabelProps) {
  const thinks = now !== undefined;
  const words = useTime(thinks, thinks && !text);
  // The two words share one place, so what stands beside them keeps its own. An old thought has only the second.
  const [seen, setSeen] = useState(thinks);
  if (thinks && !seen) setSeen(true);
  const arrow = text && <ChevronRightIcon className={cn("size-3.5 transition-transform duration-150", open && "rotate-90")} />;
  return <button type="button" disabled={!text} aria-expanded={open} aria-controls={id} onClick={() => onOpen(!open)}
    className={cn("swap h-7 items-center justify-items-start rounded-md text-sm text-muted-foreground outline-none enabled:hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50", className)}>
    {seen && <span role="status" data-off={!thinks || undefined} className="flex items-center gap-1">{mark && <span className="mr-1">{mark}</span>}<span className="shimmer">Thinking</span>{arrow}</span>}
    <span data-off={thinks || undefined} className="flex items-center gap-1">{words}{arrow}</span>
  </button>;
}

/** The thought itself, under the labels: its newest lines while the assistant thinks, or all of it once somebody opened it. */
export function ThoughtText({ thought: { id, text, now }, open }: { thought: Thought; open: boolean }) {
  const shown = open ? text : now;
  return <Reveal open={Boolean(shown)}>
    <div id={id} className={cn("my-1.5 border-l-2 pl-3", !open && "newest-lines")}>
      <Markdown writing={now !== undefined} className="text-[13px] leading-5 text-muted-foreground md:text-[13px] md:leading-5">{shown ?? ""}</Markdown>
    </div>
  </Reveal>;
}

/** Says how long it thought. The page measures it, so it doesn't know when it wasn't there from the start. */
function useTime(thinks: boolean, fromTheStart: boolean) {
  const [time, setTime] = useState(fromTheStart ? 0 : undefined);
  useLayoutEffect(() => {
    if (!thinks) return;
    const since = performance.now();
    return () => {
      const more = performance.now() - since;
      setTime(time => time === undefined ? undefined : time + more);
    };
  }, [thinks]);
  if (time === undefined) return "Thought";
  const seconds = Math.max(1, Math.round(time / 1000));
  return `Thought for ${seconds < 60 ? "" : `${Math.floor(seconds / 60)}m `}${seconds % 60}s`;
}
