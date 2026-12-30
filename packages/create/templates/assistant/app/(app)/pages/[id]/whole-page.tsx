"use client";

import { MessageCircleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef } from "react";
import { Abilities } from "@/components/abilities";
import { PageHeader } from "@/components/app-shell";
import { DialogArea } from "@/components/dialog-area";
import { FullScreenBar, FullScreenButton, useFullScreen } from "@/components/full-screen";
import { LivePage } from "@/components/live-page";
import { EarlierVersion, PageMenu, Share } from "@/components/page-actions";
import { isScene, useFills } from "@/components/scene";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { askOwn } from "@/lib/places";
import { cn } from "@/lib/utils";

export function WholePage({ page }: { page: Page }) {
  const router = useRouter();
  const area = useRef<HTMLDivElement>(null);
  const [full, setFull] = useFullScreen();
  const { title, url, owner, versions, updatedAt } = page;
  const onVersion = (version: number) => {
    router.replace(versions[0] && version < versions[0].version ? `${url}?version=${version}` : url);
    router.refresh();
  };
  // Somebody else's page stays as it is, and the person gets one of their own.
  const [label, say] = owner.me ? [`Ask ${name} to change it`, `Change my page "${title}": `] : ["Make my own version", `Make me my own version of the page "${title}": `];
  const scene = isScene(page.source);
  const fills = useFills(page.source);
  return <DialogArea value={area}><div ref={area} className={cn("dialog-area relative flex min-h-0 flex-1 flex-col bg-background", full && "full-screen")}>
    {full ? <FullScreenBar title={title} onLeave={() => setFull(false)} /> : <PageHeader title={title} actions={<>
      <PageMenu page={page} onVersion={onVersion} onDeleted={() => { router.replace("/pages"); router.refresh(); }} />
      {fills && <FullScreenButton full={false} onChange={setFull} className="max-md:hidden" />}
      <Share page={page} onChanged={() => router.refresh()} />
      <Button aria-label={label} onClick={() => router.push(askOwn(say))}><MessageCircleIcon /><span className="max-md:hidden">{label}</span></Button>
    </>} />}
    <EarlierVersion page={page} onVersion={onVersion} />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={scene ? "flex h-full flex-col" : cn("mx-auto w-full px-4 py-6 md:px-8 md:py-10", full ? "max-w-7xl" : "max-w-4xl")}>
        <LivePage page={page} onMessage={text => router.push(askOwn(text))} />
        <Abilities page={page} className={scene ? "m-4" : "mt-10"} />
        {!scene && <p className="mt-8 text-sm text-muted-foreground" suppressHydrationWarning>{owner.me ? "Yours" : `By ${owner.name}`}, changed {inSentence(dayWords(updatedAt))}</p>}
      </div>
    </div>
  </div></DialogArea>;
}
