"use client";

import { ExternalLinkIcon, LogOutIcon, MoreHorizontalIcon, ShareIcon } from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { LivePage } from "@/components/live-page";
import { isScene } from "@/components/scene";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { assistant as name } from "@/lib/brand";
import { startWorker, useArrival, useInstall } from "@/lib/device";
import type { Page } from "@/lib/pages";
import { appPath, askOwn } from "@/lib/places";
import { signOut } from "@/lib/send";

const AskForNotices = dynamic(() => import("@/components/notices").then(({ AskForNotices }) => AskForNotices), { ssr: false });
const Notifies = dynamic(() => import("@/components/notices").then(({ Notifies }) => Notifies), { ssr: false });

/** In milliseconds. An app stays in memory while it is away. After this it begins anew, with the data of the moment. */
const stale = 10 * 60_000;

/** A `native` app has its own way back, its own sign-in and a title, and the page is not to be installed from there. */
export function InstalledPage({ page, native = false }: { page: Page; native?: boolean }) {
  const router = useRouter();
  const [turn, setTurn] = useState(0);
  const scene = isScene(page.source);
  useArrival();
  useEffect(() => {
    if (window.isSecureContext && "serviceWorker" in navigator) void startWorker(page.id).catch(error => console.error("The worker of this page did not start.", error));
  }, [page.id]);
  useEffect(() => {
    // A game waits for its player.
    if (scene) return;
    let left = Date.now();
    const look = () => {
      if (document.visibilityState === "hidden") left = Date.now();
      else if (Date.now() - left > stale) { setTurn(turn => turn + 1); router.refresh(); }
    };
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [router, scene]);
  return <div className="flex h-dvh flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
    {!native && <HowToInstall />}
    {!scene && !native && <>
      <header className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4 md:pl-8">
        <h1 className="mr-auto truncate font-medium">{page.title}</h1>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={page.runs.some(({ notifies }) => notifies) ? "w-80" : "w-52"}>
            {page.runs.some(({ notifies }) => notifies) && <><Notifies page={page} /><DropdownMenuSeparator /></>}
            <DropdownMenuItem render={<a href={page.url} />}><ExternalLinkIcon />Open in {name}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void signOut(appPath(page.id)).catch(() => {})}><LogOutIcon />Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <AskForNotices page={page} />
    </>}
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={scene ? "flex h-full flex-col" : "mx-auto w-full max-w-7xl px-4 pt-2 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:px-8"}>
        <LivePage key={`${page.version}-${turn}`} page={page} onMessage={text => window.location.assign(askOwn(text))} />
      </div>
    </div>
  </div>;
}

/** Only while it isn't installed. The browser decides what the person has to press. */
function HowToInstall() {
  const { way, install } = useInstall();
  if (!way || way === "installed") return null;
  const words: Record<Exclude<typeof way, "installed">, ReactNode> = {
    button: "Install it as an app on this device.",
    share: <>To install it, press Share <ShareIcon className="inline size-4 align-text-bottom" aria-hidden /> and then "Add to Home Screen".</>,
    dock: 'To install it, press "Add to Dock" in the File menu.',
    menu: 'To install it, look for "Install" or "Add to Home Screen" in the menu of your browser.',
  };
  return <div className="flex min-h-11 shrink-0 items-center gap-2 border-b bg-muted/50 py-1.5 pr-2 pl-4 text-sm md:pl-8">
    <p className="mr-auto">{words[way]}</p>
    {way === "button" && <Button size="sm" className="max-md:h-10" onClick={() => void install()}>Install</Button>}
  </div>;
}

/** Without this, somebody who signed in with the wrong account would be stuck here. */
export function NotForYou({ id }: { id: string }) {
  useArrival();
  return <div className="grid justify-items-start gap-4">
    <p>This page is not here any more, or it is not shared with you.</p>
    <Button variant="outline" onClick={() => void signOut(appPath(id)).catch(() => {})}><LogOutIcon />Sign in as somebody else</Button>
  </div>;
}
