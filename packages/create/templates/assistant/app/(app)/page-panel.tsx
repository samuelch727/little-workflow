"use client";

import { ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Abilities } from "@/components/abilities";
import { LivePage } from "@/components/live-page";
import { EarlierVersion, PageMenu, Share, sharingOf } from "@/components/page-actions";
import { useFills } from "@/components/scene";
import { closeBeside, showBeside, SidePanel } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { pageAddress } from "@/lib/assistant";
import type { Page } from "@/lib/pages";
import { cn } from "@/lib/utils";

/** On the whole screen a page doesn't get wider than what reads well. */
const wide = "in-[.full-screen]:mx-auto in-[.full-screen]:w-full in-[.full-screen]:max-w-7xl";

/** A page beside the conversation. `address` is its id and a version, such as `4f1c@2`. */
export function PagePanel({ address }: { address: string }) {
  const [id = "", version] = address.split("@");
  const [page, setPage] = useState<Page | null>();
  const load = useCallback(async () => {
    const response = await fetch(`/api/pages/${id}?version=${version}`).catch(() => undefined);
    return response?.ok ? await response.json() as Page : null;
  }, [id, version]);
  useEffect(() => {
    let here = true;
    void load().then(page => { if (here) setPage(page); });
    return () => { here = false; };
  }, [load]);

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
  return <SidePanel fills={fills} title={page.title} note={page.owner.me ? `Version ${page.version}` : <><Icon className="size-3" />{label}, by {page.owner.name}</>} actions={<>
    <Share small page={page} onChanged={() => void load().then(setPage)} />
    <Button variant="ghost" size="icon" aria-label="Open on its own" nativeButton={false} className="max-md:size-10" render={<Link href={page.url} />}><ExternalLinkIcon /></Button>
    <PageMenu page={page} onVersion={onVersion} onDeleted={closeBeside} />
  </>}>
    <div className="flex min-h-full flex-col">
      <EarlierVersion page={page} onVersion={onVersion} />
      <LivePage page={page} className={cn(wide, "p-4 md:p-6")} onMessage={say => router.replace(`${path}?${new URLSearchParams([...params, ["say", say]])}`)} />
      <Abilities page={page} className={cn("m-4 mt-2 md:m-6 md:mt-2", wide)} />
    </div>
  </SidePanel>;
}
