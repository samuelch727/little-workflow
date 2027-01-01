"use client";

import { Popover } from "@base-ui/react/popover";
import { ArrowUpIcon, ExpandIcon, SquareDashedMousePointerIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { withPointed, type Pointed } from "@/lib/pointed";
import { cn } from "@/lib/utils";
import { FloatingBar } from "./floating-bar";
import { describe, partsAt } from "./part";

/** Starts pointing, and ends it. */
export function EditButton({ on, onChange, className }: { on: boolean; onChange: (on: boolean) => void; className?: string }) {
  return <Button variant="ghost" title="Point at what should be different" aria-pressed={on} className={cn("aria-pressed:bg-assistant-soft aria-pressed:text-assistant", className)} onClick={() => onChange(!on)}><SquareDashedMousePointerIcon />Edit</Button>;
}

type Picked = { parts: Element[]; level: number; x: number; y: number };

type Props = Pick<Pointed, "at" | "title"> & {
  on: boolean;
  /** The assistant works, so the parts it was asked about glow. */
  working?: boolean;
  /** What a bar that floats over the page holds while the person doesn't point. Without it, there is a bar only while they do. */
  bar?: ReactNode;
  onLeave: () => void;
  /** Hears when the person begins to write about a part, and when they are done. Until then, what they point at has to stay. */
  onSaying?: (saying: boolean) => void;
  /** Gets the message for the assistant. */
  onSay: (text: string) => void;
};

/**
 * Lets the person point at a part of what the assistant drew and say what should be different. It lies over the
 * interface beside it, so both stand in a place that is `relative`.
 */
export function Pointing({ at, title, on, working = false, bar, onLeave, onSaying, onSay }: Props) {
  const place = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [over, setOver] = useState<Element>();
  const [picked, setPicked] = useState<Picked>();
  const [asked, setAsked] = useState<Element[]>([]);
  const [words, setWords] = useState("");
  const look = (x: number, y: number) => partsAt(place.current!.parentElement!.querySelector(".interface")!, x, y);
  const part = picked?.parts[picked.level];
  const end = () => { setOver(undefined); setPicked(undefined); };

  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => {
    if (!on) return end();
    // Before the panel hears it, which would close. In the note, Escape only closes the note.
    const press = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (event.target as Element).closest?.("[data-pointing]")) return;
      event.preventDefault();
      event.stopPropagation();
      leave.current();
    };
    window.addEventListener("keydown", press, true);
    return () => window.removeEventListener("keydown", press, true);
  }, [on]);
  useEffect(() => { if (!working) setAsked([]); }, [working]);
  const saying = !!picked;
  useEffect(() => onSaying?.(saying), [saying]);

  function pick({ clientX: x, clientY: y }: { clientX: number; clientY: number }) {
    const parts = look(x, y);
    if (parts.length) setPicked({ parts, level: 0, x, y });
  }
  function say() {
    if (!picked || !words.trim()) return;
    onSay(withPointed({ at, title, ...describe(picked.parts, picked.level, picked) }, words.trim()));
    setAsked([...asked, part!]);
    setWords("");
    onLeave();
  }

  const asking = <>
    <span className="mr-1 truncate">What should be different?</span>
    {/* It takes the place of the button that was pressed, so the keyboard goes on from here. */}
    <Button autoFocus={!!bar} size="sm" variant="secondary" className="rounded-full max-md:h-9" onClick={event => {
      const all = place.current!.parentElement!.querySelector(".interface")!, { left, top } = event.currentTarget.getBoundingClientRect();
      setPicked({ parts: [all], level: 0, x: left, y: top });
    }}>All of it</Button>
    <Button size="icon-sm" variant="ghost" aria-label="Stop pointing" className="rounded-full max-md:size-9" onClick={onLeave}><XIcon /></Button>
  </>;
  return <><div ref={place} className={cn("absolute inset-0 z-30 flex flex-col justify-end", on ? "cursor-crosshair" : "pointer-events-none")}
    onPointerMove={event => { if (on && !picked && event.pointerType === "mouse") setOver(look(event.clientX, event.clientY)[0]); }}
    onPointerLeave={() => setOver(undefined)} onClick={event => { if (on) pick(event); }}>
    {on ? <Outline part={part ?? over} className={cn("bg-assistant/8 transition-all duration-100 ease-out motion-reduce:transition-none", part ? "ring-2" : "ring-[1.5px]")} />
      : asked.map((part, index) => <Outline key={index} part={part} asked className="animate-pulse bg-assistant/8 ring-2" />)}
    {on && !picked && !bar && <div className="arrive sticky bottom-4 z-10 mx-auto mb-4 flex max-w-full cursor-default items-center gap-1 rounded-full bg-popover py-1 pr-1 pl-4 text-sm shadow-floating" onClick={event => event.stopPropagation()} onPointerMove={event => { event.stopPropagation(); setOver(undefined); }}>{asking}</div>}
    {picked && part && <Popover.Root open onOpenChange={open => { if (!open) setPicked(undefined); }}>
      <Popover.Portal>
        <Popover.Positioner sticky side="bottom" align="start" sideOffset={8} collisionPadding={12} className="z-60" anchor={{ getBoundingClientRect: () => noteAt(part, picked) }}>
          <Popover.Popup data-pointing finalFocus={false} initialFocus={field} className="w-84 max-w-[calc(100vw-1.5rem)] origin-(--transform-origin) rounded-2xl bg-popover text-popover-foreground shadow-floating transition-[opacity,scale] duration-150 ease-out outline-none data-starting-style:scale-97 data-starting-style:opacity-0"
            // It is not in the panel, but React tells the panel what is pressed here.
            onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onPointerMove={event => event.stopPropagation()}>
            <form onSubmit={event => { event.preventDefault(); say(); }}>
              <div className="flex h-9 items-center gap-1 pt-1.5 pr-1.5 pl-3.5 text-[13px] text-muted-foreground">
                <Popover.Title className="mr-auto truncate font-normal">{describe(picked.parts, picked.level, picked).label}</Popover.Title>
                {picked.level < picked.parts.length - 1 && <Button type="button" size="sm" variant="ghost" className="h-7 max-md:h-9" onClick={() => { setPicked({ ...picked, level: picked.level + 1 }); field.current!.focus(); }}><ExpandIcon />Larger</Button>}
              </div>
              <textarea ref={field} aria-label="What should be different?" placeholder="What should be different?" rows={1} value={words} onChange={event => setWords(event.target.value)}
                className="block field-sizing-content max-h-40 min-h-10 w-full resize-none bg-transparent px-3.5 pt-1.5 text-base outline-none placeholder:text-muted-foreground md:text-[15px]"
                onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); say(); } }} />
              <div className="flex justify-end pr-2 pb-2">
                <Button type="submit" size="icon" aria-label="Send" disabled={!words.trim()} className="rounded-lg active:scale-95 max-md:size-10"><ArrowUpIcon /></Button>
              </div>
            </form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>}
  </div>
    {/* On the whole screen there is only the page, until the person points at it. */}
    {bar && <FloatingBar away={!!picked} className={on ? undefined : "in-[.full-screen]:hidden"}>{on ? asking : bar}</FloatingBar>}
  </>;
}

/** The note stands under a small part, and where the person clicked in a large one. */
function noteAt(part: Element, { x, y }: Picked) {
  const box = part.getBoundingClientRect();
  return box.height < 160 ? box : new DOMRect(x, y, 0, 0);
}

/** Follows its part, also while the page scrolls or changes. */
function Outline({ part, asked, className }: { part?: Element; /** Only until the part says something else. */ asked?: boolean; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!part) return;
    let next = 0;
    const words = part.textContent;
    const follow = () => {
      if (!box.current) return;
      const { style, parentElement } = box.current, from = parentElement!.getBoundingClientRect(), { left, top, width, height } = part.getBoundingClientRect();
      Object.assign(style, { opacity: part.isConnected && !(asked && part.textContent !== words) ? "" : "0", left: `${left - from.left - 4}px`, top: `${top - from.top - 4}px`, width: `${width + 8}px`, height: `${height + 8}px` });
      next = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(next);
  }, [part]);
  return part && <div ref={box} aria-hidden className={cn("pointer-events-none absolute rounded-lg ring-assistant", className)} />;
}

/** The part that a message is about, above its words. */
export function PointedAt({ part: { label, title } }: { part: Pointed }) {
  return <p className="ml-auto flex h-8 w-fit max-w-full items-center gap-2 rounded-lg bg-card pr-3 pl-2 text-[13px] inset-ring inset-ring-border">
    <SquareDashedMousePointerIcon className="size-4 shrink-0 text-assistant" /><span className="truncate font-medium">{label}</span><span className="truncate text-muted-foreground">{title}</span>
  </p>;
}
