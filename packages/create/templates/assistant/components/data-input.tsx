"use client";

import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, InboxIcon, PlusIcon, RefreshCwIcon, UnplugIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { isNewest, row, Words } from "@/components/abilities";
import { AddressCode, onlyHere } from "@/components/address-code";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import { assistant as name } from "@/lib/brand";
import type { DataInput } from "@/lib/data-inputs";
import { inSentence, momentWords } from "@/lib/dates";
import type { Page } from "@/lib/pages";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

// What something outside sends to a page by itself, such as a shortcut on a phone: its address, what to do over there,
// and what came last. In the menu of the page, and in the conversation where the assistant made it.

/** In milliseconds. While the person looks at it, they wait for something to come. */
const pace = 2000;
const routeOf = (id: string) => `/api/inputs/${id}`;

/** Null when it is not there any more. */
export function useInput(id: string, now?: DataInput) {
  const [input, setInput] = useState<DataInput | null | undefined>(now);
  const load = useCallback(async () => {
    const answer = await fetch(routeOf(id)).catch(() => undefined);
    // Without an answer it stays as it was.
    if (answer?.ok) setInput(await answer.json() as DataInput);
    else if (answer?.status === 404) setInput(null);
  }, [id]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, pace);
    return () => clearInterval(timer);
  }, [load]);
  return { input, load };
}

export const titleOf = ({ name, from }: Pick<DataInput, "name" | "from">) => `${name} from ${from}`;
export const stateOf = ({ on, came, at, waits, page }: DataInput) => [
  !on ? "Off" : !came ? "Nothing came yet" : "", at && `The last came ${inSentence(momentWords(at))}`, waits > 0 && page && `${waits} ${waits === 1 ? "waits" : "wait"}`,
].filter(Boolean).join(". ") + ".";

/** What comes into this page. Only its owner sees how that stands. */
export const inputsOf = (page: Page) => page.owner.me && isNewest(page) ? page.runs.flatMap(({ receives }) => receives && "id" in receives ? receives : []) : [];

/** In the menu of the page. */
export function InputItem({ input, onOpen }: { input: DataInput; onOpen: () => void }) {
  return <DropdownMenuItem className={row} onClick={onOpen}>
    <Words icon={InboxIcon} title={titleOf(input)} problem={input.problem}>{stateOf(input)}</Words>
    <ChevronRightIcon className="ml-1.5 text-muted-foreground" />
  </DropdownMenuItem>;
}

export function InputDialog({ input, open, onOpenChange }: { input?: DataInput; open: boolean; onOpenChange: (open: boolean) => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}>{input && <DialogContent className="max-h-[calc(100%-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-md">{open && <Opened now={input} />}</DialogContent>}</Dialog>;
}

function Opened({ now }: { now: DataInput }) {
  const { input, load } = useInput(now.id, now);
  if (!input) return <DialogHeader><DialogTitle>{titleOf(now)}</DialogTitle><DialogDescription>It is not here any more.</DialogDescription></DialogHeader>;
  return <>
    <DialogHeader className="pr-8"><DialogTitle className="leading-snug">{titleOf(input)}</DialogTitle><DialogDescription>{stateOf(input)}</DialogDescription></DialogHeader>
    <InputDetails input={input} onChanged={load} />
  </>;
}

/** Everything about it, under its title. `here` when it has the whole page, such as on the phone that the camera brought there. */
export function InputDetails({ input, here = false, onChanged }: { input: DataInput; here?: boolean; onChanged: () => Promise<void> }) {
  const { id, on, steps, shortcut, problem, last, waits, page } = input, route = routeOf(id);
  const [path, setPath] = useState<string>();
  const [copied, setCopied] = useState(false);
  // Once something came, it is set up.
  const [shown, setShown] = useState(!last);
  const { busy, error, run } = useWork();
  const ask = (method: "GET" | "POST") => run(async () => { setPath((await send<{ path?: string }>(method, `${route}/address`)).path); setCopied(false); });
  useEffect(() => { if (on) void ask("GET"); else setPath(undefined); }, [id, on]);
  const address = path && window.location.origin + path;
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-4 text-sm">
    {address && <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className="flex items-center gap-2 rounded-lg bg-muted/50 py-1.5 pr-1.5 pl-3">
        <code className="min-w-0 flex-1 truncate font-mono text-[13px] select-all">{address}</code>
        <Button size="sm" variant={last || copied ? "outline" : "default"} onClick={() => void navigator.clipboard?.writeText(address).then(() => setCopied(true), () => {})}>{copied ? <CheckIcon /> : <CopyIcon />}{copied ? "Copied" : "Copy"}</Button>
      </div>
      <p className="text-[13px] text-muted-foreground">Whoever has this address can add here, and can't read anything. {name} doesn't see it.</p>
    </div>}
    {last && <Came what={last} />}
    {on && <Collapsible open={shown} onOpenChange={setShown}>
      {last && <CollapsibleTrigger className="group/row flex items-center gap-1 rounded-sm text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">How to set it up<ChevronDownIcon className="size-3.5 transition-transform duration-150 group-data-panel-open/row:rotate-180" /></CollapsibleTrigger>}
      <CollapsibleContent><div className={cn("grid grid-cols-[minmax(0,1fr)] gap-4", last && "pt-2.5")}>
        {address && (onlyHere() ? <p className="text-muted-foreground">Only this computer can reach {name} now. For a phone, give {name} an https address: the README says how, under "On an iPad or a phone".</p>
          : !here && <div className="flex items-center gap-4 max-md:hidden">
            <AddressCode address={`${window.location.origin}/inputs/${id}`} label="A code that opens this on a phone" />
            <p className="text-muted-foreground">{shortcut ? "Point your iPhone's camera at this, and go on there." : "Is it a phone that sends? Point its camera at this, and go on there."}</p>
          </div>)}
        {shortcut && <Button size="lg" variant={copied ? "default" : "outline"} className={cn(!here && "md:hidden")} nativeButton={false} render={<a href={`/shortcuts/${shortcut}`} />}><PlusIcon />Add the shortcut</Button>}
        <ol className="grid gap-2.5">{steps.map((step, at) => <li key={at} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2">
        <span aria-hidden className="text-muted-foreground tabular-nums">{at + 1}</span><Markdown className="text-sm! leading-5!">{step}</Markdown>
      </li>)}</ol>
      </div></CollapsibleContent>
    </Collapsible>}
    {problem && page && <div className="grid justify-items-start gap-2">
      <p role="alert" className="wrap-anywhere text-destructive">The page couldn't read {waits === 1 ? "the last one" : `${waits} of them`}: {problem}</p>
      <p className="text-muted-foreground">Nothing is lost. Tell {name}, and the page takes {waits === 1 ? "it" : "them"} in once it can.</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => { await send("POST", `${route}/again`); await onChanged(); })}><RefreshCwIcon />Try again</Button>
    </div>}
    <FieldError>{error}</FieldError>
    <div className="-mx-2 -mb-1 flex flex-wrap gap-1 text-muted-foreground">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void ask("POST").then(onChanged)}><RefreshCwIcon />{on ? "New address" : "Switch on, with a new address"}</Button>
      {on && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => { await send("DELETE", `${route}/address`); await onChanged(); })}><UnplugIcon />Switch off</Button>}
    </div>
  </div>;
}

/** What was sent, word for word. So the person sees at once whether their phone sends the right thing. */
function Came({ what }: { what: Record<string, string> }) {
  const parts = Object.entries(what);
  return <div className="grid gap-1.5"><p className="text-[13px] text-muted-foreground">This came last</p>
    <dl className="grid max-h-60 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 overflow-y-auto rounded-lg bg-muted/50 px-3 py-2.5">
      {parts.length ? parts.map(([name, value]) => <div key={name} className="contents"><dt className="font-mono text-[13px]/5 text-muted-foreground">{name}</dt><dd className="line-clamp-4 wrap-anywhere">{value || <span className="text-muted-foreground">Empty</span>}</dd></div>) : <dd className="col-span-2 text-muted-foreground">Nothing was in it.</dd>}
    </dl></div>;
}
