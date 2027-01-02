"use client";

import { ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { isNewest } from "@/components/abilities";
import { useAssistant } from "@/components/assistant";
import { LivePage } from "@/components/live-page";
import { barButton, EarlierVersion, PageMenu, Share, sharingOf } from "@/components/page-actions";
import { EditButton, Pointing } from "@/components/pointing/pointing";
import { useFills } from "@/components/scene";
import { closeBeside, showBeside, SidePanel } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { changesPage, isClosed, pageAddress } from "@/lib/assistant";
import type { Page } from "@/lib/pages";
import { cn } from "@/lib/utils";

/** On the whole screen a page doesn't get wider than what reads well. */
const wide = "in-[.full-screen]:mx-auto in-[.full-screen]:w-full in-[.full-screen]:max-w-7xl";

/** A page beside a conversation. `address` is its id and a version, such as `4f1c@2`. Over a page of the person's own floats a bar to share it and, beside their own `chat`, to change it. */
export function PagePanel({ address, chat }: { address: string; chat?: string }) {
  const [id = "", version] = address.split("@");
  const [page, setPage] = useState<Page | null>();
  const load = useCallback(async () => {
    const response = await fetch(`/api/pages/${id}?version=${version}`).catch(() => undefined);
    return response?.ok ? await response.json() as Page : null;
  }, [id, version]);
  const { assistant, state } = useAssistant();
  const [pointing, setPointing] = useState(false);
  // They say something about a part of what they see, so a newer version waits until they are done.
  const [saying, setSaying] = useState(false);
  useEffect(() => {
    if (saying || page && pageAddress(page.id, page.version) === address) return;
    let here = true;
    void load().then(page => { if (here) setPage(page); });
    return () => { here = false; };
  }, [load, saying]);

  const fills = useFills(page?.source);
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const onVersion = (version: number) => showBeside("page", pageAddress(id, version), { quietly: true });
  if (page?.id !== id) return <SidePanel title={page === null ? "Page" : ""}>
    {page === null ? <p className="p-6 text-muted-foreground">This page is not here any more, or it is not shared with you.</p>
      : <div role="status" aria-label="Loading" className="grid gap-5 p-6"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-56" /></div>}
  </SidePanel>;
  const { label, icon: Icon } = sharingOf(page);
  const mine = page.owner.me && isNewest(page), open = chat !== undefined && !isClosed(state, chat);
  return <SidePanel fills={fills} title={page.title} note={page.owner.me ? `Version ${page.version}` : <><Icon className="size-3" />{label}, by {page.owner.name}</>} actions={<>
    <Button variant="ghost" size="icon" aria-label="Open on its own" nativeButton={false} className="max-md:size-10" render={<Link href={page.url} />}><ExternalLinkIcon /></Button>
    <PageMenu page={page} onVersion={onVersion} onChanged={() => void load().then(setPage)} onDeleted={() => { closeBeside(); router.refresh(); }} />
  </>}>
    <div className="relative flex min-h-full flex-col">
      <EarlierVersion page={page} onVersion={onVersion} />
      <LivePage page={page} className={cn(wide, "p-4 md:p-6", mine && "pb-20 md:pb-20")} onMessage={say => router.replace(`${path}?${new URLSearchParams([...params, ["say", say]])}`)} />
      {mine && <Pointing at={page.url} title={page.title} on={pointing && open} working={open && changesPage(state, chat, id)} bar={<>
        {open && <EditButton on={false} onChange={setPointing} className={barButton} />}
        <Share inBar page={page} onChanged={() => void load().then(setPage)} />
      </>} onSaying={setSaying} onLeave={() => setPointing(false)} onSay={text => {
        void assistant.tell(chat!, text);
        // On a small screen the conversation is under the panel, and the answer comes there.
        if (!matchMedia("(min-width: 64rem)").matches) closeBeside();
      }} />}
    </div>
  </SidePanel>;
}
