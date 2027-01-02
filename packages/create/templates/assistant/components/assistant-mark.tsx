import type { ComponentProps } from "react";
import { stones } from "@/lib/stones";
import { cn } from "@/lib/utils";

/**
 * What the assistant is doing, as its mark shows it.
 * `idle` a stone. `watching` one ring around it: something is being watched.
 * `working` rings move outward.
 */
export type Presence = "idle" | "watching" | "working";

/** An assistant's face. Swap the paths in `lib/stones.ts` for marks of your own and keep the three states. */
export function AssistantMark({ stone = 0, presence = "idle", className, ...props }: ComponentProps<"svg"> & { stone?: number; presence?: Presence }) {
  const { path } = stones[stone] ?? stones[0]!;
  return <svg {...props} viewBox="0 0 32 32" aria-hidden data-stone={stone} data-presence={presence} className={cn("assistant-mark size-8 shrink-0 overflow-visible text-assistant", className)}>
    {presence !== "idle" && <path className="ring" d={path} />}
    {presence === "working" && <path className="ring" d={path} />}
    <path className="stone" d={path} />
  </svg>;
}
