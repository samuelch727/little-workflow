"use client";

import { MessageCircleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { isNewest } from "@/components/abilities";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { DialogArea } from "@/components/dialog-area";
import { FullScreenBar, FullScreenButton, useFullScreen } from "@/components/full-screen";
import { LivePage } from "@/components/live-page";
import { barButton, EarlierVersion, PageMenu, Share } from "@/components/page-actions";
import { EditButton, Pointing } from "@/components/pointing/pointing";
import { isScene, useFills } from "@/components/scene";
import { Button } from "@/components/ui/button";
import { pageAddress } from "@/lib/assistant";
import { dayWords, inSentence } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { askOwn, assistantPage, own } from "@/lib/places";
import { cn } from "@/lib/utils";

export function WholePage({ page }: { page: Page }) {
  const router = useRouter();
  const area = useRef<HTMLDivElement>(null);
  const [full, setFull] = useFullScreen();
  const { assistant, state, place } = useAssistant();
  const [pointing, setPointing] = useState(false);
  const { title, url, owner, versions, updatedAt } = page;
  const onVersion = (version: number) => {
    router.replace(versions[0] && version < versions[0].version ? `${url}?version=${version}` : url);
    router.refresh();
  };
  const mine = owner.me && isNewest(page), open = place.kind !== "none";
  /** The answer comes in the conversation, with the page beside it where there is room. */
  const tell = async (text: string) => {
    const { chat } = state.open[own]!;
    router.push(matchMedia("(min-width: 64rem)").matches ? `${assistantPage()}?beside=page:${pageAddress(page.id, page.version)}` : assistantPage());
    await assistant.open(chat);
    await assistant.tell(chat, text);
  };
  const scene = isScene(page.source);
  const fills = useFills(page.source);
  return <DialogArea value={area}><div ref={area} className={cn("dialog-area relative flex min-h-0 flex-1 flex-col bg-background", full && "full-screen")}>
    {full ? <FullScreenBar title={title} onLeave={() => setFull(false)} /> : <PageHeader title={title} actions={<>
      <PageMenu page={page} onVersion={onVersion} onChanged={() => router.refresh()} onDeleted={() => { router.replace("/pages"); router.refresh(); }} />
      {fills && <FullScreenButton full={false} onChange={setFull} className="max-md:hidden" />}
      {/* Somebody else's page stays as it is, and the person gets one of their own. */}
      {!owner.me && <Button onClick={() => router.push(askOwn(`Make me my own version of the page "${title}": `))}><MessageCircleIcon />Make my own<span className="-ml-0.5 max-md:hidden">version</span></Button>}
    </>} />}
    <EarlierVersion page={page} onVersion={onVersion} />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={scene ? "relative flex h-full flex-col" : cn("relative mx-auto w-full px-4 py-6 md:px-8 md:py-10", mine && "pb-24 md:pb-24", full ? "max-w-7xl" : "max-w-4xl")}>
        <LivePage page={page} onMessage={text => router.push(askOwn(text))} />
        {mine && <Pointing at={url} title={title} on={pointing} bar={<>
          {open && <EditButton on={false} onChange={setPointing} className={barButton} />}
          <Share inBar page={page} onChanged={() => router.refresh()} />
        </>} onLeave={() => setPointing(false)} onSay={text => void tell(text)} />}
        {!scene && <p className="mt-8 text-sm text-muted-foreground" suppressHydrationWarning>{owner.me ? "Yours" : `By ${owner.name}`}, changed {inSentence(dayWords(updatedAt))}</p>}
      </div>
    </div>
  </div></DialogArea>;
}
