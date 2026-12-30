import { useEffect, useRef, useState, useSyncExternalStore } from "react";

/** The same place in a text after somebody changed it. Nothing when the letters around it are gone. */
export function movedOffset(offset: number, before?: string, after?: string): number | undefined {
  if (before === undefined || after === undefined) return;
  if (before === after) return offset;
  const shorter = Math.min(before.length, after.length);
  let start = 0, end = 0;
  while (start < shorter && before[start] === after[start]) start++;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  if (offset <= start) return offset;
  return offset >= before.length - end ? offset + after.length - before.length : undefined;
}

/** What the person does without a longer pause is one step to take back. */
export const stepPause = 700;
/** How long everybody sees where the assistant wrote. */
export const assistantStays = 4000;
export const assistantColor = "#7c3aed";

const darkness = () => window.matchMedia("(prefers-color-scheme: dark)");
export const useDark = () => useSyncExternalStore(changed => { const query = darkness(); query.addEventListener("change", changed); return () => query.removeEventListener("change", changed); }, () => darkness().matches, () => false);

/** Whether an editor has as little room as on a phone. It can also stand beside a chat. */
export function useNarrow(limit = 640) {
  const box = useRef<HTMLDivElement>(null), [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setNarrow(entry!.contentRect.width < limit));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [limit]);
  return [box, narrow] as const;
}
