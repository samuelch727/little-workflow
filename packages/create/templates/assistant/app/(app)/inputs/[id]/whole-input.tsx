"use client";

import { PageHeader } from "@/components/app-shell";
import { InputDetails, stateOf, titleOf, useInput } from "@/components/data-input";
import type { DataInput } from "@/lib/data-inputs";

export function WholeInput({ now }: { now: DataInput }) {
  const { input, load } = useInput(now.id, now);
  return <>
    <PageHeader title={titleOf(now)} note={input ? stateOf(input) : "It is not here any more."} />
    {input && <div className="flex-1 overflow-y-auto"><div className="mx-auto w-full max-w-md px-4 py-6"><InputDetails here input={input} onChanged={load} /></div></div>}
  </>;
}
