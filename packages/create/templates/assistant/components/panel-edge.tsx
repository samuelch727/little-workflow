"use client";

import { useLayoutEffect, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

/** How wide a panel is, in percent of the conversation and the panel together. The browser keeps it. Undefined until the person changes it. */
export function usePanelWidth(kind: string) {
  const name = `panel-${kind}`;
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => setWidth(Number(localStorage.getItem(name)) || undefined), [name]);
  return [width, (width: number | undefined) => {
    setWidth(width);
    if (width === undefined) localStorage.removeItem(name);
    else localStorage.setItem(name, String(width));
  }] as const;
}

type Props = { panel: RefObject<HTMLElement | null>; width: number | undefined; onWidth: (width: number | undefined) => void };

/** The left edge of a panel. The person pulls it, moves it with the arrow keys, or puts it back with two clicks. */
export function PanelEdge({ panel, width, onWidth }: Props) {
  const [pulled, setPulled] = useState(false);

  /** Gives the panel so many pixels, or as many as fit. The limits themselves are in its CSS. */
  function resize(pixels: number) {
    const whole = panel.current!.parentElement!.clientWidth;
    const { minWidth } = getComputedStyle(panel.current!);
    const least = parseFloat(minWidth), most = Math.max(least, whole - 22 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    onWidth(Math.round(Math.min(most, Math.max(least, pixels)) / whole * 1000) / 10);
  }

  const move = (event: PointerEvent) => { if (pulled) resize(panel.current!.getBoundingClientRect().right - event.clientX); };
  const press = (event: KeyboardEvent) => {
    const step = { ArrowLeft: 24, ArrowRight: -24 }[event.key];
    if (!step) return;
    event.preventDefault();
    resize(panel.current!.offsetWidth + step);
  };
  return <div role="separator" aria-orientation="vertical" aria-label="Width of the panel" aria-valuenow={width ?? 50} aria-valuemin={0} aria-valuemax={100}
    aria-valuetext={width === undefined ? "As usual" : `${Math.round(width)}%`} tabIndex={0} title="Drag to resize" data-pulled={pulled || undefined} onKeyDown={press} onDoubleClick={() => onWidth(undefined)}
    // Everything the pointer does until it is let go comes here, also over a game in the page.
    onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); setPulled(true); }}
    onPointerMove={move} onLostPointerCapture={() => setPulled(false)}
    className="group/edge absolute inset-y-0 -left-1.5 z-10 w-4 cursor-col-resize touch-none outline-none select-none max-lg:hidden *:absolute *:rounded-full *:transition-colors *:duration-150">
    <span className="inset-y-0 left-1.25 w-0.5 group-hover/edge:bg-ring group-focus-visible/edge:bg-ring group-data-pulled/edge:bg-ring" />
    <span className="top-1/2 left-1 h-10 w-1 -translate-y-1/2 bg-muted-foreground/40 group-hover/edge:bg-ring group-focus-visible/edge:bg-ring group-data-pulled/edge:bg-ring" />
  </div>;
}
