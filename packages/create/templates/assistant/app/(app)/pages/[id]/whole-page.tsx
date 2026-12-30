"use client";

import { MessageCircleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { Abilities } from "@/components/abilities";
import { PageHeader } from "@/components/app-shell";
import { LivePage } from "@/components/live-page";
import { EarlierVersion, PageMenu, Share } from "@/components/page-actions";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { askOwn } from "@/lib/places";

export function WholePage({ page }: { page: Page }) {
  const router = useRouter();
  const { title, url, owner, versions, updatedAt } = page;
  const onVersion = (version: number) => {
    router.replace(versions[0] && version < versions[0].version ? `${url}?version=${version}` : url);
    router.refresh();
  };
  // Somebody else's page stays as it is, and the person gets one of their own.
  const [label, say] = owner.me ? [`Ask ${name} to change it`, `Change my page "${title}": `] : ["Make my own version", `Make me my own version of the page "${title}": `];
  return <>
    <PageHeader title={title} actions={<>
      <PageMenu page={page} onVersion={onVersion} onDeleted={() => { router.replace("/pages"); router.refresh(); }} />
      <Share page={page} onChanged={() => router.refresh()} />
      <Button aria-label={label} onClick={() => router.push(askOwn(say))}><MessageCircleIcon /><span className="max-md:hidden">{label}</span></Button>
    </>} />
    <EarlierVersion page={page} onVersion={onVersion} />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-4 py-6 md:px-8 md:py-10">
        <LivePage page={page} onMessage={text => router.push(askOwn(text))} />
        <Abilities page={page} className="mt-10" />
        <p className="mt-8 text-sm text-muted-foreground" suppressHydrationWarning>{owner.me ? "Yours" : `By ${owner.name}`}, changed {inSentence(dayWords(updatedAt))}</p>
      </div>
    </div>
  </>;
}
