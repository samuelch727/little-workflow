"use client";

import { PageView } from "@little-ui/react/chat";
import { useEffect, useRef, useState } from "react";
import { InPage } from "@/components/page-files";
import { isScene } from "@/components/scene";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { actionsIn, interfaces, pictures } from "@/lib/interfaces";
import type { Page } from "@/lib/pages";
import { cn } from "@/lib/utils";

/** A page with the data of this moment. `onMessage` gets what a button in it says to the assistant. A game takes the height of its place, and `className` is for everything else. */
export function LivePage({ page, onMessage, className }: { page: Page; onMessage?: (text: string) => void; className?: string }) {
  const [answer, setAnswer] = useState<{ give: (may: boolean) => void }>();
  /** Whether this person lets the page save, which only some pages ask. They say so once. */
  const may = async () => {
    if (!page.asks || localStorage.getItem(page.asks)) return true;
    const yes = await new Promise<boolean>(give => setAnswer({ give }));
    setAnswer(undefined);
    if (yes) localStorage.setItem(page.asks, "yes");
    return yes;
  };
  const save = async (order: unknown) => {
    if (!await may()) throw new Error("Nothing was saved.");
    return actionsIn(page.id).save(order);
  };
  return <>
    <InPage value={page.id}><PageView {...interfaces} actions={{ save }} page={page} onMessage={onMessage} className={cn("interface", isScene(page.source) ? "scene scene-fills" : className)} /></InPage>
    <AlertDialog open={answer !== undefined} onOpenChange={open => { if (!open) answer?.give(false); }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>Save to {page.owner.name}'s page?</AlertDialogTitle><AlertDialogDescription>It can also save the company data that it shows you, and {page.owner.name} can read what it saves.</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={() => answer?.give(true)}>Save</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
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
    <span className="absolute top-5 left-1/2 block w-[680px] origin-top -translate-x-1/2 scale-[.48] rounded-2xl bg-background p-8 shadow-raised sm:scale-[.56] [&_svg]:overflow-visible">{seen && <InPage value={page.id}><PageView {...pictures} page={page} className="interface" /></InPage>}</span>
  </span>;
}
