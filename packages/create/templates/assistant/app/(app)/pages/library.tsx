"use client";

import { LayoutGridIcon } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/app-shell";
import { AssistantMark } from "@/components/assistant-mark";
import { Miniature } from "@/components/live-page";
import { sharingOf } from "@/components/page-actions";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { assistant as name } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { askInMain } from "@/lib/topics";

export function Library({ pages }: { pages: Page[] }) {
  return <>
    <PageHeader title="Pages" />
    {pages.length === 0 ? <Nothing /> : <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="mx-auto grid w-full max-w-5xl gap-x-6 gap-y-8 p-4 sm:grid-cols-2 md:p-6">
        {pages.map(page => {
          const { label, icon: Icon } = sharingOf(page);
          const { id, url, title, owner, updatedAt } = page;
          return <li key={id}><Link href={url} className="group grid gap-3 rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            <Miniature page={page} />
            <span className="grid gap-1 px-1">
              <span className="font-medium group-hover:underline underline-offset-4">{title}</span>
              <span className="flex items-center gap-1.5 text-sm text-muted-foreground"><Icon className="size-3.5" />{label}
                <time dateTime={updatedAt} suppressHydrationWarning className="ml-auto">{owner.me ? dayWords(updatedAt) : `${owner.name}, ${inSentence(dayWords(updatedAt))}`}</time></span>
            </span>
          </Link></li>;
        })}
      </ul>
    </div>}
  </>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">No pages yet</EmptyTitle>
      <EmptyDescription className="text-base">Ask {name} for something you want to look at again, for example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {["Make me a page of our sales, week by week.", "Make me a page that shows what is low in stock."].map(text =>
        <Button key={text} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askInMain(text)} />}><LayoutGridIcon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}
