"use client";

import { CheckIcon, ChevronDownIcon, ChevronUpIcon, PaletteIcon, SearchIcon, XIcon } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuGroup, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** Puts the cursor back into the document after a menu. */
const Back = createContext<(() => void) | undefined>(undefined);

/**
 * The row of tools over a document, the same in every editor: the panel, undo, how text looks, Insert, what fits the thing that is marked, and at the right Zoom and Find.
 * On a phone it scrolls sideways, and `end` stays in sight.
 */
export function Toolbar({ label, back, end, children }: { label: string; back?: () => void; end?: ReactNode; children: ReactNode }) {
  return <Back value={back}><div role="toolbar" aria-label={label} className="no-scrollbar flex h-11 shrink-0 items-center gap-0.5 overflow-x-auto border-b bg-background pl-2 md:pl-3">
    {children}
    <span className="sticky right-0 z-10 ml-auto flex h-full items-center gap-0.5 bg-background pr-2 md:pr-3 shadow-[-0.75rem_0_0.75rem_-0.25rem_var(--background)]">{end}</span>
  </div></Back>;
}

type Tool = Omit<ComponentProps<typeof Button>, "children"> & { label: string; keys?: string; on?: boolean; children: ReactNode };
/** `on` is for what the text under the cursor already has. */
export function Tool({ label, keys, on, children, className, ...props }: Tool) {
  return <Button type="button" variant="ghost" size="icon" title={keys ? `${label} (${keys})` : label} aria-label={label} aria-pressed={on} data-on={on || undefined}
    // The text keeps the cursor.
    onMouseDown={event => event.preventDefault()} className={cn("text-muted-foreground data-on:bg-muted data-on:text-foreground max-md:size-9", className)} {...props}>{children}</Button>;
}

export const ToolGap = () => <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />;

type ToolMenuProps = { label: string; shown: ReactNode; on?: boolean; disabled?: boolean; plain?: boolean; align?: "start" | "end"; className?: string; popup?: string; children: ReactNode };
export function ToolMenu({ label, shown, on, disabled, plain, align = "start", className, popup, children }: ToolMenuProps) {
  const back = useContext(Back);
  const leave = () => { const { activeElement: now } = document; if (!now || now === document.body || now.closest("[role=menu], [role=toolbar]")) back!(); return false; };
  return <DropdownMenu>
    <DropdownMenuTrigger render={<Button type="button" variant="ghost" disabled={disabled} title={label} aria-label={label} data-on={on || undefined} className={cn("gap-0.5 px-1.5 font-normal text-muted-foreground data-on:bg-muted data-on:text-foreground max-md:h-9", plain && "px-0 w-8 max-md:w-9", className)} />}>{shown}{!plain && <ChevronDownIcon className="size-3.5! opacity-60" />}</DropdownMenuTrigger>
    <DropdownMenuContent align={align} finalFocus={back && leave} className={cn("w-auto min-w-44", popup)}>{children}</DropdownMenuContent>
  </DropdownMenu>;
}

/** What a choice looks like, at the right of its name. */
export const Example = ({ children }: { children: ReactNode }) => <DropdownMenuShortcut className="pl-6 tabular-nums tracking-normal">{children}</DropdownMenuShortcut>;

/** A row of icons inside a menu, for choices that a picture says faster than a word. */
export function IconRow({ label, choices }: { label: string; choices: { label: string; icon: ReactNode; on?: boolean; disabled?: boolean; run: () => void }[] }) {
  return <DropdownMenuGroup><DropdownMenuLabel className="sr-only">{label}</DropdownMenuLabel><div className="flex gap-0.5">
    {choices.map(({ label, icon, on, disabled, run }) => <DropdownMenuItem key={label} aria-label={label} title={label} disabled={disabled} data-on={on || undefined} onClick={run} className="size-8 justify-center p-0 text-muted-foreground data-on:bg-muted data-on:text-foreground max-md:size-10">{icon}</DropdownMenuItem>)}
  </div></DropdownMenuGroup>;
}

/** A field inside a menu. Letters belong to the field, and Enter takes what it says. */
function MenuField({ label, value, unit, onSave }: { label: string; value: string; unit?: string; onSave: (text: string) => void }) {
  const [text, setText] = useState(value);
  return <label className="flex items-center gap-1.5 px-1.5 py-1 text-sm text-muted-foreground"><span className="sr-only">{label}</span>
    <input inputMode="decimal" value={text} onChange={event => setText(event.target.value)} onFocus={event => event.target.select()} onKeyDown={event => { if (event.key === "Escape" || event.key === "Tab") return; event.stopPropagation(); if (event.key === "Enter") onSave(text); }}
      className="h-7 w-14 rounded-md border bg-transparent px-2 text-foreground tabular-nums outline-none focus:border-ring" />{unit}</label>;
}

const sizes = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 60, 72];
export function SizeMenu({ size, disabled, onPick }: { size?: number; disabled?: boolean; onPick: (size: number) => void }) {
  const [round, setRound] = useState(0);
  return <ToolMenu label="Size" disabled={disabled} popup="min-w-28" shown={<span className="min-w-5 text-left tabular-nums">{size ?? "–"}</span>}>
    <MenuField key={`${size} ${round}`} label="Size" value={String(size ?? "")} unit="pt" onSave={text => { const next = Number(text.replace(",", ".")); if (next >= 1 && next <= 1600) onPick(next); setRound(round + 1); }} />
    <DropdownMenuSeparator />
    {sizes.map(each => <DropdownMenuCheckboxItem closeOnClick key={each} checked={each === size} onClick={() => onPick(each)}>{each}</DropdownMenuCheckboxItem>)}
  </ToolMenu>;
}

/** The names of the fonts, each written in itself. */
export function FontMenu({ font, fonts, disabled, onPick }: { font?: string | null; fonts: readonly string[]; disabled?: boolean; onPick: (font: string) => void }) {
  return <ToolMenu label="Font" disabled={disabled} popup="min-w-52" shown={<span className="w-18 truncate text-left">{font ?? "Mixed"}</span>}>
    {fonts.map(each => <DropdownMenuCheckboxItem closeOnClick key={each} checked={each === font} onClick={() => onPick(each)} style={{ fontFamily: `"${each}"` }}>{each}</DropdownMenuCheckboxItem>)}
  </ToolMenu>;
}

export const inks = ["#000000", "#5f6368", "#9aa0a6", "#dadce0", "#ffffff", "#c5221f", "#c26401", "#b58900", "#137333", "#1a5fb4", "#6c47d8", "#c03f77", "#f9d7d3", "#fde3c8", "#fcf0c3", "#d5eedb", "#d8e6fb", "#e6defa"];
/** A color of the document itself has a name (`value`), so that it changes with the document. */
export type Ink = { value: string; hex: string };
const dark = (hex: string) => { const [red, green, blue] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)); return red! * 0.3 + green! * 0.59 + blue! * 0.11 < 150; };

/** `first` are the document's own colors. `all` is for a file that knows only some. */
export function InkMenu({ label, icon, ink, none = "Automatic", first = [], all, disabled, onPick, children }: { label: string; icon: ReactNode; ink?: string | null; none?: string; first?: Ink[]; all?: Ink[]; disabled?: boolean; onPick: (ink?: string) => void; children?: ReactNode }) {
  const swatch = ({ value, hex }: Ink) => { const on = ink?.toLowerCase() === value.toLowerCase(); return <DropdownMenuItem key={value} aria-label={hex} aria-current={on || undefined} onClick={() => onPick(value)} className="size-7 justify-center rounded-md p-0 ring-1 ring-foreground/10 ring-inset focus:ring-2 focus:ring-ring max-md:size-9" style={{ background: hex, color: dark(hex) ? "#fff" : "#18181b" }}>{on && <CheckIcon className="text-current!" />}</DropdownMenuItem>; };
  return <ToolMenu plain label={label} shown={icon} disabled={disabled} popup="min-w-0 p-2">
    {first.length > 0 && <><DropdownMenuGroup><DropdownMenuLabel className="px-0.5 pt-0">In this document</DropdownMenuLabel><div className="grid grid-cols-6 gap-1">{first.map(swatch)}</div></DropdownMenuGroup><DropdownMenuSeparator className="mx-0 my-2" /></>}
    <div className="grid grid-cols-6 gap-1">{(all ?? inks.map(hex => ({ value: hex, hex }))).map(swatch)}</div>
    <div className="mt-1 flex items-center gap-1">
      <DropdownMenuItem className="flex-1" onClick={() => onPick()}>{none}</DropdownMenuItem>
      {!all && <OwnInk ink={ink?.startsWith("#") ? ink : undefined} onPick={onPick} />}
    </div>
    {children && <DropdownMenuSeparator className="mx-0" />}{children}
  </ToolMenu>;
}

/** Any other color. The browser says `change` once, when the person has decided. */
function OwnInk({ ink, onPick }: { ink?: string; onPick: (ink: string) => void }) {
  const field = useRef<HTMLInputElement>(null), pick = useRef(onPick);
  useEffect(() => { pick.current = onPick; });
  useEffect(() => { const input = field.current!, done = () => pick.current(input.value); input.addEventListener("change", done); return () => input.removeEventListener("change", done); }, []);
  return <label title="Another color" className="relative flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-within:ring-2 focus-within:ring-ring max-md:size-9"><PaletteIcon className="size-4" />
    <input ref={field} type="color" aria-label="Another color" defaultValue={ink ?? "#6c47d8"} onKeyDown={event => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); }} className="absolute inset-0 cursor-default opacity-0" /></label>;
}

export function ZoomMenu({ zoom, fits, levels = [0.5, 0.75, 1, 1.25, 1.5, 2, 4], onPick, children }: { zoom: number; fits?: boolean; levels?: readonly number[]; onPick: (zoom: number) => void; children?: ReactNode }) {
  return <ToolMenu label="Zoom" align="end" popup="min-w-32" shown={<span className="tabular-nums">{Math.round(zoom * 100)}%</span>}>
    {children}
    {children && <DropdownMenuSeparator />}
    {levels.map(level => <DropdownMenuCheckboxItem closeOnClick key={level} checked={!fits && Math.abs(level - zoom) < 0.005} onClick={() => onPick(level)}>{level * 100}%</DropdownMenuCheckboxItem>)}
  </ToolMenu>;
}

/** How many rows and columns a new table has. */
export function TableSizes({ onPick }: { onPick: (rows: number, columns: number) => void }) {
  const [[rows, columns], setSize] = useState([1, 1]);
  return <DropdownMenuGroup className="p-1"><DropdownMenuLabel className="px-0 pt-0 tabular-nums">{rows} × {columns}</DropdownMenuLabel>
    <div className="grid grid-cols-6 gap-1">{Array.from({ length: 36 }, (_, at) => { const row = Math.floor(at / 6) + 1, column = at % 6 + 1; return <DropdownMenuItem key={at} aria-label={`${row} rows, ${column} columns`} data-on={row <= rows && column <= columns || undefined} onFocus={() => setSize([row, column])} onMouseEnter={() => setSize([row, column])} onClick={() => onPick(row, column)} className="size-5 rounded-sm p-0 ring-1 ring-foreground/15 ring-inset data-on:bg-foreground/15 max-md:size-8" />; })}</div>
  </DropdownMenuGroup>;
}

type FindProps = { place: string; text: string; count: number; at: number; busy?: boolean; onText: (text: string) => void; onStep: (step: 1 | -1) => void; onClose: () => void; replace?: { one: (text: string) => void; all: (text: string) => void } };
/** Takes the place of the tools while somebody looks for something. */
export function FindBar({ place, text, count, at, busy, onText, onStep, onClose, replace }: FindProps) {
  const [next, setNext] = useState(""), looks = text.trim() !== "", field = "h-full min-w-0 flex-1 bg-transparent px-2 outline-none";
  const leave = (event: React.KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } };
  return <div role="search" onKeyDown={leave} className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1 border-b bg-background pr-2 pl-3 text-sm md:pr-3 md:pl-5">
    <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    <div className="flex h-11 min-w-40 flex-1 items-center"><input autoFocus aria-label="Find" placeholder={`Find in ${place}`} value={text} onChange={event => onText(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) onStep(event.shiftKey ? -1 : 1); }} className={field} />
      {looks && !busy && <span className="shrink-0 px-1 text-xs text-muted-foreground tabular-nums">{count ? `${Math.max(0, at) + 1} of ${count}` : "Not found"}</span>}</div>
    {replace && <div className="order-last flex h-11 min-w-40 flex-1 items-center gap-1 max-md:basis-full max-md:border-t md:order-none"><span aria-hidden className="mr-1 h-5 w-px bg-border max-md:hidden" />
      <input aria-label="Replace with" placeholder="Replace with" value={next} onChange={event => setNext(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && count) replace.one(next); }} className={field} />
      <Button type="button" variant="ghost" className="px-2 font-normal" disabled={!count} onClick={() => replace.one(next)}>Replace</Button><Button type="button" variant="ghost" className="px-2 font-normal" disabled={!count} onClick={() => replace.all(next)}>All</Button></div>}
    <Tool label="Before" onClick={() => onStep(-1)} disabled={!count}><ChevronUpIcon /></Tool>
    <Tool label="Next" onClick={() => onStep(1)} disabled={!count}><ChevronDownIcon /></Tool>
    <Tool label="Close" onClick={onClose}><XIcon /></Tool>
  </div>;
}

/** Mod+F opens our own row instead of the browser's. */
export function useFindKey(open: () => void) {
  const now = useRef(open);
  useEffect(() => { now.current = open; });
  useEffect(() => {
    const press = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") { event.preventDefault(); event.stopPropagation(); now.current(); } };
    window.addEventListener("keydown", press, true);
    return () => window.removeEventListener("keydown", press, true);
  }, []);
}

/** A panel at the left of a document: its pages, its headings or its slides. */
export function SidePanel({ label, narrow, className, children }: { label: string; narrow: boolean; className?: string; children: ReactNode }) {
  return <nav aria-label={label} className={cn("w-56 shrink-0 overflow-y-auto border-r bg-background p-2", narrow && "absolute inset-y-0 left-0 z-20 shadow-lg", className)}>{children}</nav>;
}

/** ⌘ on a Mac and Ctrl everywhere else. */
export const keys = (letters: string) => typeof navigator !== "undefined" && /Mac|iP/u.test(navigator.platform) ? letters.replace("Mod+", "⌘").replace("Shift+", "⇧") : letters.replace("Mod+", "Ctrl+");
