"use client";

import { PageHeader } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@/components/ui/empty";

/** Shown in place of a page that could not be made, for example while LittleDB does not answer. */
export default function PageError({ reset }: { reset: () => void }) {
  return <>
    <PageHeader title="Something went wrong" />
    <Empty>
      <EmptyHeader><EmptyDescription className="text-base">This page could not be loaded.</EmptyDescription></EmptyHeader>
      <EmptyContent><Button variant="outline" onClick={reset}>Try again</Button></EmptyContent>
    </Empty>
  </>;
}
