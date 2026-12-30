"use client";

import { MaximizeIcon, MinimizeIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Whether something fills the screen, and a way to change that. What it is about covers the window with the class
 * `full-screen`, and the browser gives the window the whole screen. An iPhone can't do that, so there it fills the window.
 */
export function useFullScreen() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) return;
    const leave = () => { if (!document.fullscreenElement) setFull(false); };
    const press = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) setFull(false); };
    // The whole document and not only one part of it, because menus and dialogs stand at its end.
    document.documentElement.requestFullscreen?.().catch(() => {});
    document.addEventListener("fullscreenchange", leave);
    document.addEventListener("keydown", press);
    return () => {
      document.removeEventListener("fullscreenchange", leave);
      document.removeEventListener("keydown", press);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, [full]);
  return [full, setFull] as const;
}

type Props = { full: boolean; onChange: (full: boolean) => void; small?: boolean; className?: string };

export function FullScreenButton({ full, onChange, small, className }: Props) {
  const label = full ? "Leave full screen" : "Full screen";
  return <Button variant="ghost" size={small ? "icon-sm" : "icon"} aria-label={label} title={label} className={cn("max-md:size-10", className)} onClick={() => onChange(!full)}>{full ? <MinimizeIcon /> : <MaximizeIcon />}</Button>;
}

/** Stands above what fills the screen. */
export function FullScreenBar({ title, onLeave }: { title: string; onLeave: () => void }) {
  return <header className="flex h-11 shrink-0 items-center gap-2 border-b pr-1.5 pl-4">
    <h2 className="mr-auto truncate text-sm font-medium">{title}</h2>
    <FullScreenButton full onChange={onLeave} />
  </header>;
}
