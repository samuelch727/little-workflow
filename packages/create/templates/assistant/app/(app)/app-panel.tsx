"use client";

import { BookOpenIcon, CheckIcon, ChevronDownIcon, CircleAlertIcon, HandIcon, LinkIcon, LogInIcon, MoreHorizontalIcon, UsersIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useAssistant } from "@/components/assistant";
import { addressOfApp, isWhole, sharingWords, signsIn, SignInHere, useApp, ways } from "@/components/built-app";
import { closeBeside, SidePanel } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { assistant as pebble } from "@/lib/brand";
import type { Shown, Whole } from "@/lib/built-apps/apps";
import { momentWords } from "@/lib/dates";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";
import { AppSignInForm } from "./app-sign-in-form";
import { Who } from "./built-app";

/** An app that somebody here built, beside the conversation: for who built it how it is set up and how its calls went, for others their sign-in. */
export function AppPanel({ id }: { id: string }) {
  const app = useApp(id);
  if (!app) return <SidePanel title={app === null ? "App" : ""}>
    {app === null ? <p className="p-6 text-muted-foreground">This app is not here any more, or it is not shared with you.</p>
      : <div role="status" aria-label="Loading" className="grid gap-5 p-6"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-56" /></div>}
  </SidePanel>;
  const note = app.sharing ? <><CheckIcon className="size-3" />{app.sharing === "me" ? "On, only for you" : `On, for ${app.sharing === "all" ? "everyone" : sharingWords(app)}`}</> : "Draft, only you";
  return <SidePanel title={app.title} note={note} actions={<Menu app={app} />}>
    {isWhole(app) ? <Inside app={app} /> : <div className="grid gap-4 p-4 text-sm">{app.about && <p>{app.about}</p>}{app.state !== "on" && <SignInHere app={app} />}</div>}
  </SidePanel>;
}

/** What a change on the panel does. The assistant hears of it with its next call. */
function useChange({ id }: Shown) {
  const { assistant } = useAssistant();
  const { busy, error, run } = useWork();
  const change = (body: object, then?: () => void) => void run(async () => { await send("PATCH", addressOfApp(id), body); assistant.appsChanged(); then?.(); });
  return { busy, error, run, change };
}

function Menu({ app }: { app: Shown | Whole }) {
  const { assistant } = useAssistant();
  const { id, title, about, sharing } = app;
  const { busy, error, run, change } = useChange(app);
  const [open, setOpen] = useState<"change" | "remove">();
  const done = () => setOpen(undefined);
  const changes = isWhole(app), signedIn = app.state === "on" && signsIn(app);
  if (!changes && !signedIn) return null;
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Change it and more" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {changes && <DropdownMenuItem onClick={() => setOpen("change")}>Change name</DropdownMenuItem>}
        {signedIn && <DropdownMenuItem onClick={() => void run(async () => { await send("DELETE", `${addressOfApp(id)}/sign-in`); assistant.appsChanged(); })}>Sign out</DropdownMenuItem>}
        {changes && <DropdownMenuItem variant="destructive" onClick={() => setOpen("remove")}>Remove</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={open === "change"} onOpenChange={open => { if (!open) done(); }}><DialogContent>
      <form className="contents" onSubmit={event => { event.preventDefault(); change(Object.fromEntries(new FormData(event.currentTarget)), done); }}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <Field><FieldLabel htmlFor="app-name">Name</FieldLabel><Input id="app-name" name="title" required maxLength={60} defaultValue={title} /></Field>
        <Field><FieldLabel htmlFor="app-about">What do you use it for?</FieldLabel><Textarea id="app-about" name="about" maxLength={300} defaultValue={about} /></Field>
        <FieldError>{error}</FieldError>
        <DialogFooter><Button type="submit" disabled={busy}>Save</Button></DialogFooter>
      </form>
    </DialogContent></Dialog>
    <Dialog open={open === "remove"} onOpenChange={open => { if (!open) done(); }}><DialogContent>
      <DialogHeader><DialogTitle>Remove {title}?</DialogTitle><DialogDescription>{sharing && sharing !== "me" ? "Everyone loses it, with their sign-ins." : "Its setup, its sign-in and its log are deleted."}</DialogDescription></DialogHeader>
      <FieldError>{error}</FieldError>
      <DialogFooter><Button variant="ghost" autoFocus onClick={done}>Keep it</Button><Button variant="destructive" disabled={busy} onClick={() => void run(async () => { await send("DELETE", addressOfApp(id)); closeBeside(); assistant.appsChanged(); })}>Remove</Button></DialogFooter>
    </DialogContent></Dialog>
  </>;
}

function Inside({ app }: { app: Whole }) {
  const problems = app.log.filter(({ problem }) => problem).length;
  return <Tabs defaultValue="setup" className="min-h-full gap-0 text-sm">
    <div className="sticky top-0 z-10 bg-background px-4 pt-3 pb-1"><TabsList className="w-full"><TabsTrigger value="setup">Setup</TabsTrigger><TabsTrigger value="log">Log</TabsTrigger></TabsList></div>
    <TabsContent value="setup" className="px-4 pt-1 pb-8"><Setup app={app} /></TabsContent>
    <TabsContent value="log" className="px-4 pt-2 pb-8"><Log app={app} problems={problems} /></TabsContent>
  </Tabs>;
}

function Fact({ icon, label, action, children }: { icon: ReactNode; label: string; action?: ReactNode; children: ReactNode }) {
  return <div className="flex min-h-11 items-center gap-3 py-1.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">{icon}<span className="w-16 shrink-0 text-muted-foreground">{label}</span><span className="min-w-0 flex-1 wrap-anywhere">{children}</span>{action}</div>;
}

/** So many calls that are off. The rest is a click away. */
const few = 5;

function Setup({ app }: { app: Whole }) {
  const { id, title, url, signIn, wanted, state, sharing, calls } = app;
  const [open, setOpen] = useState<"sign-in" | "who">();
  const [all, setAll] = useState(false);
  const { error, change } = useChange(app);
  const on = calls.filter(({ on }) => on), off = calls.filter(({ on }) => !on), rest = all ? off : off.slice(0, on.length ? 0 : few);
  const close = () => setOpen(undefined);
  return <div className="grid gap-6">
    <div className="divide-y">
      <Fact icon={<LinkIcon />} label="Address">{url.replace(/^https:\/\//u, "")}</Fact>
      <Fact icon={<LogInIcon />} label="Sign-in" action={<Button size="sm" variant="ghost" onClick={() => setOpen("sign-in")}>{signIn ? "Change" : "Set up"}</Button>}>{signIn ? ways[signIn.way].short : <span className="text-muted-foreground">{wanted ? "Not saved yet" : "None"}</span>}</Fact>
      <Fact icon={<UsersIcon />} label="Who" action={on.length > 0 && !wanted && <Button size="sm" variant="ghost" onClick={() => setOpen("who")}>{sharing ? "Change" : "Share"}</Button>}>{sharingWords(app)}</Fact>
    </div>
    {signIn && signsIn(signIn) && state !== "on" && <div className="grid gap-3 rounded-xl bg-muted/50 p-3.5"><p className="font-medium">{state === "again" ? "Your sign-in has ended" : "You aren't signed in"}</p><SignInHere app={app} /></div>}
    <section>
      <div className="flex items-baseline justify-between pb-1"><h3 className="font-medium">What {pebble} can do there</h3><span className="text-muted-foreground tabular-nums">{on.length} of {calls.length}</span></div>
      <FieldError className="pb-1">{error}</FieldError>
      {calls.length ? <ul className="divide-y border-t">{[...on, ...rest].map(call => <CallRow key={call.name} call={call} onChange={set => change({ calls: { [call.name]: set } })} />)}</ul>
        : <p className="border-t py-4 text-muted-foreground">Nothing yet.</p>}
      {off.length > rest.length || all && off.length ? <Button variant="ghost" size="sm" className="mt-1 -ml-2 text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${off.length - rest.length} more`}<ChevronDownIcon className={cn("transition-transform", all && "rotate-180")} /></Button> : null}
    </section>
    <Note app={app} />
    <Dialog open={open === "sign-in"} onOpenChange={open => { if (!open) close(); }}><DialogContent className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto p-0">
      <DialogHeader className="p-4 pb-0"><DialogTitle>{title}</DialogTitle>{signIn && <DialogDescription>Another way or another address signs everybody out.</DialogDescription>}</DialogHeader>
      <AppSignInForm key={id} app={app} onSaved={close} />
    </DialogContent></Dialog>
    <Dialog open={open === "who"} onOpenChange={open => { if (!open) close(); }}><DialogContent>
      <DialogHeader><DialogTitle>Who can use {title}?</DialogTitle></DialogHeader><Who app={app} onDone={close} />
    </DialogContent></Dialog>
  </div>;
}

/** What the assistant knows about the app beyond its calls. It writes here too, so what it wrote comes in while nobody types. */
function Note({ app }: { app: Whole }) {
  const { note, title } = app;
  const [text, setText] = useState(note), [saved, setSaved] = useState(note);
  useEffect(() => { if (text === saved) setText(note); setSaved(note); }, [note]);
  const { busy, error, change } = useChange(app);
  return <section><Field className="gap-2">
    <FieldLabel htmlFor="app-note" className="flex items-center gap-2"><BookOpenIcon className="size-4 text-muted-foreground" />How to use it</FieldLabel>
    <Textarea id="app-note" value={text} maxLength={4000} onChange={event => setText(event.target.value)} className="min-h-20 text-base md:text-sm" />
    <div className="flex min-h-8 items-center justify-between gap-3"><FieldDescription>{pebble} reads this each time it uses {title}.</FieldDescription>{text !== saved && <Button size="sm" disabled={busy} onClick={() => change({ note: text }, () => setSaved(text))}>Save</Button>}</div>
    <FieldError>{error}</FieldError>
  </Field></section>;
}

type Call = Whole["calls"][number];

function CallRow({ call: { title, about, method, path, on, asks, alone, last }, onChange }: { call: Call; onChange: (set: { on?: boolean; asks?: boolean; alone?: boolean }) => void }) {
  const wrong = last?.problem;
  return <li><Collapsible>
    <div className="flex items-center gap-3 py-1.5">
      <CollapsibleTrigger className="group/row flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronDownIcon className="size-4 shrink-0 -rotate-90 text-muted-foreground transition-transform group-data-panel-open/row:rotate-0" />
        <span className={cn("truncate", !on && "text-muted-foreground")}>{title}</span>
        {on && <span className={cn("ml-auto flex shrink-0 items-center gap-1 text-[13px] text-muted-foreground tabular-nums", wrong && "text-destructive")}>{wrong ? <><CircleAlertIcon className="size-3.5" />{last.status ?? "Failed"}</> : asks ? <><HandIcon className="size-3.5" />Asks first</> : last && <><CheckIcon className="size-3.5" />{last.ms} ms</>}</span>}
      </CollapsibleTrigger>
      <Switch checked={on} onCheckedChange={on => onChange({ on })} aria-label={title} />
    </div>
    <CollapsibleContent><div className="mb-2 ml-6 grid gap-2 rounded-lg bg-muted/50 p-3">
      <p className="font-mono text-[13px] wrap-anywhere">{method === "MCP" ? path : <><b className="font-medium">{method}</b> {path}</>}</p>
      {about && <p className="text-muted-foreground">{about}</p>}
      {wrong && <p className="text-destructive">{wrong}</p>}
      {last?.answer && <p className="max-h-40 overflow-y-auto font-mono text-[13px] wrap-anywhere text-muted-foreground">{last.answer}</p>}
      <label className="flex min-h-9 items-center justify-between gap-3">Asks the person first<Switch checked={asks} onCheckedChange={asks => onChange({ asks })} /></label>
      {!asks && <label className="flex min-h-9 items-center justify-between gap-3">Also while nobody is here<Switch checked={alone} onCheckedChange={alone => onChange({ alone })} /></label>}
    </div></CollapsibleContent>
  </Collapsible></li>;
}

function Log({ app, problems }: { app: Whole; problems: number }) {
  const [only, setOnly] = useState(false);
  const { log, title, signIn } = app;
  if (!log.length) return <p className="py-6 text-center text-muted-foreground">Every call to {title} shows up here.</p>;
  return <div className="grid gap-2">
    <div className="flex gap-1">{[false, true].map(each => <Button key={String(each)} size="sm" variant={only === each ? "secondary" : "ghost"} aria-pressed={only === each} onClick={() => setOnly(each)}>{each ? `Problems ${problems}` : "All"}</Button>)}</div>
    <ul className="divide-y border-t">{log.filter(({ problem }) => !only || problem).map(line => <LogLine key={line.id} line={line} title={title} sends={signIn && "sends" in signIn && signIn.sends ? Object.keys(signIn.sends.headers ?? {}) : signIn?.way === "signed" ? ["Authorization"] : []} />)}</ul>
  </div>;
}

function LogLine({ line: { at, who, what, status, ms, problem, asked, answer }, title, sends }: { line: Whole["log"][number]; title: string; sends: string[] }) {
  const call = status !== null || asked !== null;
  return <li><Collapsible>
    <CollapsibleTrigger className="group/row grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 rounded-md py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <span className={cn("truncate text-[13px]", call && "font-mono")}>{what}</span>
      <span className={cn("flex items-center gap-1 text-[13px] tabular-nums", problem ? "text-destructive" : "text-muted-foreground")}>{problem && <CircleAlertIcon className="size-3.5" />}{status ?? (problem ? "Failed" : "OK")}{ms !== null && call && <span className="w-16 text-right text-muted-foreground">{ms} ms</span>}</span>
      <span className="truncate text-[13px] text-muted-foreground"><time dateTime={at}>{momentWords(at)}</time>, {who ?? "you"}</span>
    </CollapsibleTrigger>
    <CollapsibleContent><div className="mb-2 grid gap-1.5 rounded-lg bg-muted/50 p-3 text-[13px]">
      {problem && <p>{problem}</p>}
      {who ? <p className="text-muted-foreground">Only {who} could see what was asked and what {title} answered.</p> : call && <>
        {asked && <p className="font-mono wrap-anywhere whitespace-pre-wrap">{asked}</p>}
        {sends.map(name => <p key={name} className="font-mono text-muted-foreground">{name}: ••••</p>)}
        {answer && <p className="max-h-60 overflow-y-auto font-mono wrap-anywhere whitespace-pre-wrap text-muted-foreground">{answer}</p>}</>}
    </div></CollapsibleContent>
  </Collapsible></li>;
}
