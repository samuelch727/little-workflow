"use client";

import type { XlsxContextMenuActionId, XlsxContextMenuRenderProps } from "@extend-ai/react-xlsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { SheetGrid } from "./sheet-grid";

type Entry = { label: string; keys?: string; run: () => void; off?: boolean; drops?: boolean } | "gap";

/** What the grid offers by itself and fits Pebble. */
const kept: XlsxContextMenuActionId[] = ["cut", "copy", "paste", "clearContents", "mergeCells", "unmergeCells", "rowHeight", "columnWidth", "hideRows", "unhideRows", "hideColumns", "unhideColumns"];

/** The menu of a cell, a row, a column, a chart or a picture. */
export function SheetMenu({ context, actions, runAction, closeMenu, position, error, grid, mayChange }: XlsxContextMenuRenderProps & { grid: SheetGrid; mayChange: boolean }) {
  const box = useRef<HTMLDivElement>(null), [place, setPlace] = useState(position);
  const own = (run: () => void) => () => { closeMenu(); run(); }, { kind } = context, drawing = kind === "chart" || kind === "image";
  const given = (ids: XlsxContextMenuActionId[]): Entry[] => ids.flatMap(id => { const action = actions.find(each => each.id === id); return action && kept.includes(id) ? [{ label: action.label.charAt(0) + action.label.slice(1).toLowerCase(), keys: action.shortcut, off: action.disabled, drops: action.destructive, run: () => void runAction(id) }] : []; });
  const rows = kind !== "column", columns = kind !== "row";
  const entries: Entry[] = drawing ? mayChange ? [{ label: "Delete", drops: true, run: own(() => grid.dropDrawing(context.chart?.id ?? context.image?.id)) }] : [] : [
    ...given(["cut", "copy", "paste"]),
    ...mayChange ? [
      "gap" as const,
      ...rows ? [{ label: "Insert row above", run: own(() => grid.insert("row")) }, { label: "Insert row below", run: own(() => grid.insert("row", true)) }] : [],
      ...columns ? [{ label: "Insert column left", run: own(() => grid.insert("column")) }, { label: "Insert column right", run: own(() => grid.insert("column", true)) }] : [],
      "gap" as const,
      ...rows ? [{ label: "Delete row", drops: true, run: own(() => grid.take("row")) }] : [], ...columns ? [{ label: "Delete column", drops: true, run: own(() => grid.take("column")) }] : [], ...given(["clearContents"]),
      "gap" as const, ...given(["mergeCells", "unmergeCells", "rowHeight", "columnWidth", "hideRows", "unhideRows", "hideColumns", "unhideColumns"]),
    ] : [],
  ];
  useLayoutEffect(() => {
    const { width, height } = box.current!.getBoundingClientRect();
    setPlace({ x: Math.max(8, Math.min(position.x, window.innerWidth - width - 8)), y: Math.max(8, Math.min(position.y, window.innerHeight - height - 8)) });
    box.current!.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [position.x, position.y]);
  useEffect(() => {
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) closeMenu(); };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [closeMenu]);
  const step = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); closeMenu(); }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const all = [...box.current!.querySelectorAll<HTMLElement>("button:not(:disabled)")], at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
  };
  if (!entries.length) return null;
  return <div ref={box} role="menu" onKeyDown={step} style={{ left: place.x, top: place.y }} className="fixed z-50 max-h-[calc(100dvh-1rem)] min-w-52 overflow-y-auto rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
    {entries.map((entry, at) => entry === "gap" ? at > 0 && entries[at + 1] !== undefined && entries[at + 1] !== "gap" && <div key={at} role="separator" className="-mx-1 my-1 h-px bg-border" />
      : <button key={at} type="button" role="menuitem" disabled={entry.off} onClick={entry.run} className={cn("flex w-full items-center justify-between gap-6 rounded-md px-1.5 py-1 text-left outline-none focus:bg-accent focus:text-accent-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-50 max-md:py-2", entry.drops && "text-destructive focus:text-destructive")}>
        {entry.label}{entry.keys && <span className="text-xs text-muted-foreground max-md:hidden">{entry.keys}</span>}
      </button>)}
    {error && <p role="alert" className="px-1.5 py-1 text-destructive">{error}</p>}
  </div>;
}
