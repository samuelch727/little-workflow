"use client";

import { PageView } from "@little-ui/react/chat";
import { useEffect, useRef, useState } from "react";
import { isScene } from "@/components/scene";
import { interfaces, pictures } from "@/lib/interfaces";
import type { Page } from "@/lib/pages";
import { cn } from "@/lib/utils";

/** A page with the data of this moment. `onMessage` gets what a button in it says to the assistant. A game takes the height of its place, and `className` is for everything else. */
export function LivePage({ page, onMessage, className }: { page: Page; onMessage?: (text: string) => void; className?: string }) {
  return <PageView {...interfaces} page={page} onMessage={onMessage} className={cn("interface", isScene(page.source) ? "scene scene-fills" : className)} />;
}

/** The page itself, small, as its own picture. It starts when it comes into sight. */
export function Miniature({ page }: { page: Page }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const watcher = new IntersectionObserver(([entry]) => { if (entry!.isIntersecting) setSeen(true); }, { rootMargin: "200px" });
    watcher.observe(frame.current!);
    return () => watcher.disconnect();
  }, []);
  return <span ref={frame} aria-hidden inert className="pointer-events-none relative block h-56 overflow-hidden rounded-xl bg-muted/60 shadow-raised">
    {/* A chart measures its labels at this size and leaves too little room for them. */}
    <span className="absolute top-5 left-1/2 block w-[680px] origin-top -translate-x-1/2 scale-[.48] rounded-2xl bg-background p-8 shadow-raised sm:scale-[.56] [&_svg]:overflow-visible">{seen && <PageView {...pictures} page={page} className="interface" />}</span>
  </span>;
}
