import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * What the assistant is doing, as its mark shows it.
 * `idle` a stone. `watching` one ring around it: something is being watched.
 * `working` rings move outward.
 */
export type Presence = "idle" | "watching" | "working";

/** Every assistant is a stone of its own. The first one is the person's own assistant. The colors are in `app/globals.css`, by the same number. */
export const stones = [
  { name: "Violet", path: "M16.3 8.2c4.6 0 8.1 2.8 8.1 7.4 0 5.1-3.8 8.7-8.7 8.7-4.8 0-7.9-3.3-7.9-7.8 0-5.1 3.7-8.3 8.5-8.3Z" },
  { name: "Teal", path: "M14.6 9.6c5.6-.7 10.6 1.7 11 6 .4 4.5-4.2 7.2-9.4 7.5-5.4.3-9.7-1.9-9.9-6.2-.2-4 3.3-6.7 8.3-7.3Z" },
  { name: "Clay", path: "M17.7 7.2c3.6.9 6.5 4.9 6.7 9.2.2 4.6-2.9 8.1-7.4 8.2-5 .1-9.2-2.7-9.3-7.2-.1-5.3 5-11.5 10-10.2Z" },
  { name: "Rose", path: "M13.2 7.9c4.3-1 8.2.7 10.3 4.3 2.3 4 .9 8.9-3.3 11-4.3 2.1-9.4.6-11.5-3.4-2.3-4.5-.6-10.7 4.5-11.9Z" },
  { name: "Slate", path: "M11.9 9.3c4-1.9 9.8-1.5 12 1.8 2.3 3.5 1.1 9.2-2.6 11.6-3.9 2.5-10.3 2-12.7-1.4-2.5-3.6-.9-9.9 3.3-12Z" },
];

/** An assistant's face. Swap the paths for marks of your own and keep the three states. */
export function AssistantMark({ stone = 0, presence = "idle", className, ...props }: ComponentProps<"svg"> & { stone?: number; presence?: Presence }) {
  const { path } = stones[stone] ?? stones[0]!;
  return <svg {...props} viewBox="0 0 32 32" aria-hidden data-stone={stone} data-presence={presence} className={cn("assistant-mark size-8 shrink-0 overflow-visible text-assistant", className)}>
    {presence !== "idle" && <path className="ring" d={path} />}
    {presence === "working" && <path className="ring" d={path} />}
    <path className="stone" d={path} />
  </svg>;
}
