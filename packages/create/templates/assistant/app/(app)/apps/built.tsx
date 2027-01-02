"use client";

import { ChevronDownIcon, ChevronRightIcon, CheckIcon, MessageCircleIcon, PlugIcon, PlusIcon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { openWindow, signInOnPage, useAppsChanged } from "@/components/built-app";
import { showBeside, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import type { BuiltApps } from "@/lib/apps";
import type { Shown } from "@/lib/built-apps/apps";
import { askOwn } from "@/lib/places";
import { send, useWork } from "@/lib/send";
import { AppPanel } from "../app-panel";
import { AppInitial } from "@/components/app-tags";

// What the Apps page has about the apps that people here built.

/** The page, with the app that is open beside it. */
export function BesideApps({ children }: { children: ReactNode }) {
  const appsChanged = useAppsChanged();
  const beside = useBeside(), router = useRouter(), seen = useRef(appsChanged);
  useEffect(() => { if (seen.current !== appsChanged) router.refresh(); seen.current = appsChanged; }, [appsChanged, router]);
  return <div className="flex min-h-0 flex-1">
    <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    {beside?.kind === "app" && <AppPanel key={beside.id} id={beside.id} />}
  </div>;
}

/** The assistant builds it with them, in their own conversation. */
const build = askOwn("I want to build an app with our own API.");

export const BuildOne = () => <Button nativeButton={false} render={<Link href={build} />}><PlusIcon data-icon="inline-start" />Build an app</Button>;

export function AddMenu({ onConnect }: { onConnect: () => void }) {
  const router = useRouter();
  return <DropdownMenu>
    <DropdownMenuTrigger render={<Button />}><PlusIcon data-icon="inline-start" />Add an app<ChevronDownIcon data-icon="inline-end" /></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-60">
      <Way icon={<PlugIcon />} title="Connect one" about="From the list, or an MCP server" onPick={onConnect} />
      <Way icon={<MessageCircleIcon />} title="Build your own" about="From your API, in a chat" onPick={() => router.push(build)} />
    </DropdownMenuContent>
  </DropdownMenu>;
}

const Way = ({ icon, title, about, onPick }: { icon: ReactNode; title: string; about: string; onPick: () => void }) => <DropdownMenuItem className="items-start gap-2.5 p-2 [&>svg]:mt-0.5" onClick={onPick}>
  {icon}<span className="grid"><span className="font-medium">{title}</span><span className="text-muted-foreground">{about}</span></span>
</DropdownMenuItem>;

/** An admin says whether an app may use an address inside the company's network. */
export function Wanted({ host, by }: { host: string; by: string | null }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [answered, setAnswered] = useState(false);
  const answer = (allow: boolean) => void run(async () => { await send("POST", "/api/built-apps/inside", { host, allow }); setAnswered(true); router.refresh(); });
  if (answered) return null;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted/40 px-4 py-2.5 text-sm">
    <ShieldAlertIcon className="size-4 shrink-0 text-muted-foreground" />
    <p className="min-w-0 flex-1 basis-56 wrap-anywhere">{by ?? "Somebody"} wants to build an app with <b className="font-medium">{host}</b>, inside your network.</p>
    <span className="ml-auto flex gap-2"><Button variant="ghost" size="sm" className="max-md:h-10" disabled={busy} onClick={() => answer(false)}>Don't</Button><Button size="sm" className="max-md:h-10" disabled={busy} onClick={() => answer(true)}>Allow</Button></span>
    <FieldError className="basis-full">{error}</FieldError>
  </div>;
}

/** The addresses there that an admin allowed. They take one back here, and then no app reaches it. */
export function InsideNetwork({ addresses }: { addresses: BuiltApps["inside"]["allowed"] }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  return <Collapsible className="border-t text-sm"><div className="mx-auto w-full max-w-3xl px-4 py-1.5">
    <CollapsibleTrigger className="group/row flex min-h-10 w-full items-center gap-2 rounded-md text-left text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <ShieldCheckIcon className="size-4 shrink-0" />Allowed inside your network<span className="tabular-nums">{addresses.length}</span>
      <ChevronDownIcon className="ml-auto size-4 shrink-0 transition-transform group-data-panel-open/row:rotate-180" />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="max-h-60 divide-y overflow-y-auto">{addresses.map(({ host, apps }) => <li key={host} className="flex items-center gap-3 py-1.5">
        <span className="min-w-0 flex-1 wrap-anywhere">{host}{apps.length > 0 && <span className="text-muted-foreground"> {apps.join(", ")}</span>}</span>
        <Button variant="ghost" size="sm" className="max-md:h-10" disabled={busy} aria-label={`Take back ${host}`} onClick={() => void run(async () => { await send("POST", "/api/built-apps/inside", { host, allow: false }); router.refresh(); })}>Take back</Button>
      </li>)}</ul>
      <FieldError className="pb-1">{error}</FieldError>
    </CollapsibleContent>
  </div></Collapsible>;
}

const says = ({ sharing, state, way, about }: Shown) => sharing === null ? "Draft"
  : state === "again" ? "It has ended your sign-in" : state === "sign-in" ? "Sign in to use it"
    : about || (way === undefined || way === "none" || way === "signed" ? "No sign-in needed" : way === "key-all" ? "One key for everyone" : "Your own sign-in");

export function BuiltRow({ app }: { app: Shown }) {
  const { id, title, state, sharing, way } = app;
  const { busy, error, run } = useWork();
  const open = () => showBeside("app", id);
  const onPage = way === "page" || way === "oauth";
  return <li className="py-2">
    <div className="flex items-center gap-2">
      <button type="button" onClick={open} className="-mx-2 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <AppInitial of={title} />
        <span className="grid min-w-0 flex-1"><span className="truncate font-medium">{title}</span><span className="truncate text-sm text-muted-foreground">{says(app)}</span></span>
        {state === "on" && sharing !== null && <span className="flex items-center gap-1 text-sm text-muted-foreground"><CheckIcon className="size-3.5" />Connected</span>}
        {(state === "on" || state === "unset") && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
      </button>
      {(state === "sign-in" || state === "again") && <Button variant="outline" disabled={busy} onClick={() => { if (!onPage) return open(); const opened = openWindow(); void run(() => signInOnPage(id, opened)); }}>{state === "again" ? "Sign in again" : "Sign in"}</Button>}
    </div>
    <FieldError className="pt-1">{error}</FieldError>
  </li>;
}
