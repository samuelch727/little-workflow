"use client";

import { ChevronDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** The row of tools over a document. On a phone it scrolls sideways. */
export function Toolbar({ label, children }: { label: string; children: ReactNode }) {
  return <div role="toolbar" aria-label={label} className="no-scrollbar flex h-11 shrink-0 items-center gap-0.5 overflow-x-auto border-b bg-background px-2 md:px-3">{children}</div>;
}

type Tool = Omit<ComponentProps<typeof Button>, "children"> & { label: string; keys?: string; on?: boolean; children: ReactNode };
/** `on` is for what the text under the cursor already has. */
export function Tool({ label, keys, on, children, className, ...props }: Tool) {
  return <Button type="button" variant="ghost" size="icon" title={keys ? `${label} (${keys})` : label} aria-label={label} aria-pressed={on} data-on={on || undefined}
    // The text keeps the cursor.
    onMouseDown={event => event.preventDefault()} className={cn("text-muted-foreground data-on:bg-muted data-on:text-foreground max-md:size-9", className)} {...props}>{children}</Button>;
}

export const ToolGap = () => <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />;

export function ToolMenu({ label, shown, className, children }: { label: string; shown: ReactNode; className?: string; children: ReactNode }) {
  return <DropdownMenu>
    <DropdownMenuTrigger render={<Button type="button" variant="ghost" title={label} aria-label={label} className={cn("gap-1 px-2 font-normal text-muted-foreground max-md:h-9", className)} />}>{shown}<ChevronDownIcon className="size-3.5! opacity-60" /></DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="w-auto min-w-44">{children}</DropdownMenuContent>
  </DropdownMenu>;
}

/** ⌘ on a Mac and Ctrl everywhere else. */
export const keys = (letters: string) => typeof navigator !== "undefined" && /Mac|iP/u.test(navigator.platform) ? letters.replace("Mod+", "⌘").replace("Shift+", "⇧") : letters.replace("Mod+", "Ctrl+");
