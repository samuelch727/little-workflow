"use client";

import { DatabaseIcon } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/app-shell";
import { AssistantMark } from "@/components/assistant-mark";
import { sharingOf } from "@/components/page-actions";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { assistant as name } from "@/lib/brand";
import type { Database } from "@/lib/databases";
import { dayWords, inSentence, sizeWords } from "@/lib/dates";
import { askOwn } from "@/lib/places";

export function Databases({ databases }: { databases: Database[] }) {
  return <>
    <PageHeader title="Databases" />
    {databases.length === 0 ? <Nothing /> : <div className="min-h-0 flex-1 overflow-y-auto">
      <ul className="mx-auto w-full max-w-4xl divide-y p-4 md:p-6">
        {databases.map(database => <li key={database.id}><Line database={database} /></li>)}
      </ul>
    </div>}
  </>;
}

function Line({ database: { url, title, pages, shared, owner, size, updatedAt } }: { database: Database }) {
  const { label, icon: Icon } = sharingOf({ shared, owner });
  return <Link href={url} className="flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 outline-none hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50">
    <DatabaseIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
    <span className="grid min-w-0 flex-1 leading-snug"><span className="truncate font-medium">{title}</span>
      {(owner.me || pages.length > 0) && <span className="truncate text-xs text-muted-foreground">{pages.length ? pages.map(({ title }) => title).join(", ") : "No page uses it"}</span>}</span>
    <span className="flex w-36 shrink-0 items-center gap-1.5 text-sm text-muted-foreground max-md:w-auto"><Icon className="size-3.5" aria-label={owner.me ? label : undefined} /><span className="truncate max-md:hidden">{owner.me ? label : owner.name}</span></span>
    <span className="w-36 shrink-0 truncate text-right text-sm text-muted-foreground max-md:hidden" suppressHydrationWarning>{size === undefined ? "Postgres" : sizeWords(size)}, {inSentence(dayWords(updatedAt))}</span>
  </Link>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Nothing shared yet</EmptyTitle>
      <EmptyDescription className="text-base">What a page keeps is in the menu of that page (⋯), under Data. To get such a page, ask {name}, for example:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {["Make a page where we write down repairs.", "Make a page that tracks our stock, and who takes what."].map(text =>
        <Button key={text} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askOwn(text)} />}><DatabaseIcon className="text-muted-foreground" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}
