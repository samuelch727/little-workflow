import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * What the assistant is doing, as its mark shows it.
 * `idle` a stone. `watching` one ring around it: something is being watched.
 * `working` rings move outward. `new` a dot: it wrote while the person was away, or it waits for an answer.
 */
export type Presence = "idle" | "watching" | "working" | "new";

const stone = "M16.3 8.2c4.6 0 8.1 2.8 8.1 7.4 0 5.1-3.8 8.7-8.7 8.7-4.8 0-7.9-3.3-7.9-7.8 0-5.1 3.7-8.3 8.5-8.3Z";

/** The assistant's face. Swap the path for your own mark and keep the four states. */
export function AssistantMark({ presence = "idle", className, ...props }: ComponentProps<"svg"> & { presence?: Presence }) {
  return <svg {...props} viewBox="0 0 32 32" aria-hidden data-presence={presence} className={cn("assistant-mark size-8 shrink-0 overflow-visible text-assistant", className)}>
    {presence !== "idle" && <path className="ring" d={stone} />}
    {presence === "working" && <path className="ring" d={stone} />}
    <path className="stone" d={stone} />
    {presence === "new" && <circle cx="25.5" cy="7" r="5" className="fill-signal" />}
  </svg>;
}
