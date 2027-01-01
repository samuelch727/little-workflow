"use client";

import { GripVerticalIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { DialogArea } from "@/components/dialog-area";
import { cn } from "@/lib/utils";

const across = { left: "left-3 md:left-4", center: "inset-x-0 mx-auto", right: "right-3 md:right-4" };
// Under the header of the page or the panel, and over the line with the buttons of a game.
const down = { top: "top-17", bottom: "bottom-4 in-[.dialog-area:has(.scene-fills)]:bottom-14" };
type Spot = { x: keyof typeof across; y: keyof typeof down };
const columns = Object.keys(across) as Spot["x"][];

/** The browser keeps where the person put it, for all pages. */
const kept = "floating-bar";
function keptSpot(): Spot {
  const [y, x] = localStorage.getItem(kept)?.split(" ") ?? [];
  return { x: columns.find(each => each === x) ?? "center", y: y === "top" ? "top" : "bottom" };
}

type Props = { /** Out of sight for now, in its place. */ away?: boolean; className?: string; children: ReactNode };

/**
 * A bar that floats over a page, at the bottom in the middle. The person drags it to any corner, or moves it with the
 * arrow keys. It stands in the `DialogArea`, so it stays while the page scrolls.
 */
export function FloatingBar(props: Props) {
  const area = useContext(DialogArea);
  const [floor, setFloor] = useState<HTMLElement | null>();
  useEffect(() => setFloor(area?.current), [area]);
  return floor && createPortal(<Bar floor={floor} {...props} />, floor);
}

function Bar({ floor, away, className, children }: Props & { floor: HTMLElement }) {
  const bar = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState(keptSpot);
  const [pulled, setPulled] = useState(false);
  const dragged = useRef(false);
  const letGo = useRef<AbortController>(undefined);
  useEffect(() => {
    // Else a phone takes a flick for scrolling, and the next tap only ends that.
    const keep = (event: TouchEvent) => { if (dragged.current) event.preventDefault(); };
    const { current } = bar;
    current!.addEventListener("touchmove", keep, { passive: false });
    return () => { current!.removeEventListener("touchmove", keep); letGo.current?.abort(); };
  }, []);

  /** Goes to its place from where it is now. */
  function settle(next: Spot) {
    const { current } = bar, from = current!.getBoundingClientRect();
    flushSync(() => setSpot(next));
    current!.style.translate = "";
    const to = current!.getBoundingClientRect();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) current!.animate({ translate: [`${from.left - to.left}px ${from.top - to.top}px`, "0px 0px"] }, { duration: 320, easing: "cubic-bezier(.23, 1, .32, 1)" });
    localStorage.setItem(kept, `${next.y} ${next.x}`);
  }

  function pull(event: PointerEvent) {
    if (event.button || !event.isPrimary) return;
    const { current } = bar, { pointerId, clientX, clientY } = event, place = floor.getBoundingClientRect();
    // It may still be on its way to its place. Then it goes on from where it is.
    const now = current!.getBoundingClientRect();
    for (const each of current!.getAnimations()) each.cancel();
    const rest = current!.getBoundingClientRect(), already = { x: now.left - rest.left, y: now.top - rest.top };
    const within = (value: number, least: number, most: number) => Math.max(least, Math.min(most, value));
    const draw = (x: number, y: number) => {
      current!.style.translate = `${within(x, place.left + 8 - rest.left, place.right - 8 - rest.right)}px ${within(y, place.top + 8 - rest.top, place.bottom - 8 - rest.bottom)}px`;
    };
    if (already.x || already.y) draw(already.x, already.y);
    let trail = [{ x: clientX, y: clientY, at: event.timeStamp }];
    const { signal } = letGo.current = new AbortController();
    setPulled(true);

    window.addEventListener("pointermove", ({ pointerId: id, clientX: x, clientY: y, timeStamp: at }) => {
      if (id !== pointerId) return;
      if (!dragged.current) {
        // A press on a button moves a little too.
        if (Math.hypot(x - clientX, y - clientY) < 5) return;
        dragged.current = true;
        current!.setPointerCapture(pointerId);
      }
      draw(already.x + x - clientX, already.y + y - clientY);
      trail = [...trail.filter(each => at - each.at < 80), { x, y, at }];
    }, { signal });
    const end = ({ pointerId: id, timeStamp: at }: globalThis.PointerEvent) => {
      if (id !== pointerId) return;
      letGo.current!.abort();
      setPulled(false);
      if (!dragged.current) return already.x || already.y ? settle(spot) : undefined;
      // Thrown, it goes on for a moment, so a short flick is enough for the other side.
      const first = trail[0]!, last = trail.at(-1)!, far = at - last.at < 80 && last.at > first.at ? 160 / (last.at - first.at) : 0;
      const box = current!.getBoundingClientRect(), half = box.width / 2;
      const x = box.left + half - place.left + (last.x - first.x) * far, y = box.top + box.height / 2 - place.top + (last.y - first.y) * far;
      const centers = { left: half, center: place.width / 2, right: place.width - half };
      settle({ x: columns.reduce((best, each) => Math.abs(centers[each] - x) < Math.abs(centers[best] - x) ? each : best), y: y < place.height / 2 ? "top" : "bottom" });
      // The click that comes now is no press on a button.
      setTimeout(() => { dragged.current = false; });
    };
    window.addEventListener("pointerup", end, { signal });
    window.addEventListener("pointercancel", end, { signal });
  }

  function press(event: KeyboardEvent) {
    const { x, y } = spot, step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const next: Spot | undefined = step ? { x: columns[columns.indexOf(x) + step] ?? x, y } : event.key === "ArrowUp" ? { x, y: "top" } : event.key === "ArrowDown" ? { x, y: "bottom" } : undefined;
    if (!next) return;
    event.preventDefault();
    settle(next);
  }

  return <div ref={bar} role="toolbar" aria-label="Your page" inert={away} data-pulled={pulled || undefined} onPointerDown={pull}
    onClickCapture={event => { if (dragged.current) { event.preventDefault(); event.stopPropagation(); } }}
    className={cn("arrive absolute z-30 flex w-fit max-w-[calc(100%-1.5rem)] touch-none items-center gap-0.5 rounded-full bg-popover p-1 text-sm text-popover-foreground shadow-floating transition-[opacity,scale] duration-150 ease-out select-none inert:scale-95 inert:opacity-0 data-pulled:cursor-grabbing", across[spot.x], down[spot.y], className)}>
    <button type="button" aria-label="Move this bar with the arrow keys" title="Drag to any corner" onKeyDown={press}
      className="grid h-8 w-6 shrink-0 cursor-grab place-items-center rounded-full pl-1 text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 in-data-pulled:cursor-grabbing max-md:h-10 max-md:w-8"><GripVerticalIcon className="size-4" /></button>
    {children}
  </div>;
}
