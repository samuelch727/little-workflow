"use client";

import { useState, type ReactNode } from "react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

/** A part of the page that opens and closes in place, so what stands below it moves instead of jumping. While it closes it shows what it showed last. */
export function Reveal({ open, className, children }: { open: boolean; className?: string; children: ReactNode }) {
  const [last, setLast] = useState(children);
  if (open && last !== children) setLast(children);
  return <Collapsible open={open}>
    <CollapsibleContent className={cn(
      "h-(--collapsible-panel-height) overflow-clip transition-[height,opacity] duration-200 ease-out [overflow-clip-margin:4px]",
      "data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0 motion-reduce:transition-opacity",
      className,
    )}>{open ? children : last}</CollapsibleContent>
  </Collapsible>;
}
