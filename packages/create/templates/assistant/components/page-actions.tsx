"use client";

import { Building2Icon, CheckIcon, DatabaseIcon, DownloadIcon, HistoryIcon, ImagesIcon, LockIcon, MoreHorizontalIcon, Trash2Icon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Abilities, Ability, useSchedule } from "@/components/abilities";
import { useAssistant } from "@/components/assistant";
import { useColleagues } from "@/components/assistant-form";
import { InputDialog, InputItem, inputsOf } from "@/components/data-input";
import { Either } from "@/components/either";
import { Install } from "@/components/install";
import { Uploads } from "@/components/page-files";
import { PeoplePicker } from "@/components/people-picker";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { inSentence, momentWords } from "@/lib/dates";
import type { DataInput } from "@/lib/data-inputs";
import type { Database } from "@/lib/databases";
import type { Document } from "@/lib/documents";
import type { Runs } from "@/lib/functions";
import { namesOf } from "@/lib/names";
import type { SharedForm } from "@/lib/page-access";
import type { Page } from "@/lib/pages";
import { send, useWork } from "@/lib/send";

/** Who can open it, in words. Somebody else's says only how it came to this person. */
export function sharingOf({ shared: { everyone, teams, people }, owner }: Pick<Shareable, "shared" | "owner">) {
  if (everyone) return { label: "Everyone", icon: Building2Icon };
  if (!owner.me) return { label: teams[0] ?? "Shared with you", icon: UsersIcon };
  const list = [...teams.map(name => ({ name })), ...people];
  return list.length ? { label: namesOf(list, 1), icon: UsersIcon } : { label: "Only me", icon: LockIcon };
}
export const isShared = ({ shared: { everyone, teams, people } }: Pick<Page, "shared">) => everyone || teams.length + people.length > 0;

/** A button in the bar that floats over a page. */
export const barButton = "rounded-full px-3 max-md:h-10";

/** What a person keeps here: a page or a document. Both have versions in the same way. */
type Kept = Page | Document;
/** All of these are shared in the same way. */
type Shareable = Kept | Database;
const isDocument = (kept: Shareable): kept is Document => "kind" in kept;
const isDatabase = (kept: Shareable): kept is Database => "copies" in kept;
const wordOf = (kept: Shareable) => isDocument(kept) ? "document" : isDatabase(kept) ? "database" : "page";
const routeOf = (kept: Shareable) => `/api/${wordOf(kept)}s/${kept.id}`;

/** Says who can open it, and lets its owner change that. `inBar` is for the bar that floats over a page, which has words for everything. */
export function Share({ page, small, inBar, onChanged }: { page: Shareable; onChanged: () => void; small?: boolean; inBar?: boolean }) {
  const [open, setOpen] = useState(false);
  const { label, icon: Icon } = sharingOf(page);
  if (!page.owner.me) return null;
  // The list may be another one since the page was opened, for example from the person's phone.
  const show = () => { setOpen(true); onChanged(); };
  return <>
    {inBar ? <Button variant="ghost" title={`Now: ${label}`} className={barButton} onClick={show}><Icon />Share</Button>
      : <Button variant={small ? "ghost" : "outline"} aria-label={`Share. Now: ${label}`} onClick={show}><Icon /><span className="max-w-48 truncate max-md:hidden">{label}</span></Button>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md"><Sharing key={JSON.stringify([page.shared, "open" in page && page.open])} page={page} onDone={() => { setOpen(false); onChanged(); }} /></DialogContent>
    </Dialog>
  </>;
}

/** The list of who can open it. It is the page's own, whichever assistant made it. */
function Sharing({ page, onDone }: { page: Shareable; onDone: () => void }) {
  const { state, me } = useAssistant();
  const { people: colleagues } = useColleagues();
  const { busy, error, run } = useWork();
  const [form, setForm] = useState<SharedForm>(() => ({ ...page.shared, people: page.shared.people.map(({ id }) => id) }));
  const opens = "open" in page, [change, setChange] = useState(opens && page.open);
  const title = `Who can ${isDatabase(page) ? "read" : "open"} this ${wordOf(page)}?`;
  const store = "runs" in page ? page.runs.find(({ store, saves }) => store && saves)?.store : undefined;
  const fill = (change: Partial<SharedForm>) => setForm({ ...form, ...change });
  const others = form.everyone || form.teams.length + form.people.length > 0;
  return <form className="contents" onSubmit={event => {
    event.preventDefault();
    void run(async () => { await send("PATCH", routeOf(page), { shared: form, ...opens && { open: change && others } }); onDone(); });
  }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle>{isDatabase(page) && <DialogDescription>They and their assistants can read all that is in it, also what its pages don't show them.</DialogDescription>}{"runs" in page && <DialogDescription>They get only the page, not your chats or your assistants. Each person sees only the data they are allowed to see.{page.runs.some(({ saves }) => saves) && " They can also save in it."}</DialogDescription>}</DialogHeader>
    <div className="grid gap-2">
      <Either name="everyone" value={form.everyone} options={[["Only these people", false], ["Everyone", true]]} onChange={everyone => fill({ everyone })} />
      {form.everyone ? <FieldDescription>The whole company, and whoever joins later.</FieldDescription>
        : <PeoplePicker label={title} from={colleagues} first={me} whole={[...new Set(colleagues.map(({ team }) => team))]} people={form.people} teams={form.teams} onPick={fill}
          several={state.assistants.flatMap(({ name, team, people }) => team === undefined && people.length > 1 ? { name: `Everyone who has ${name}`, people: people.map(({ id }) => id) } : [])} />}
    </div>
    {opens && others && <Field orientation="horizontal"><FieldLabel htmlFor="share-change" className="flex-1">They can change it</FieldLabel><Switch id="share-change" checked={change} onCheckedChange={setChange} /></Field>}
    {store && others && <FieldDescription>For their assistants to answer questions from it, also share its database, <Link href={`/databases/${store.id}`}>{store.name}</Link>.</FieldDescription>}
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="submit" disabled={busy}>Save</Button></DialogFooter>
  </form>;
}

/** The versions that are kept, in a menu of their own. */
export function Versions({ page, onVersion }: { page: Kept; onVersion: (version: number) => void }) {
  if (page.versions.length < 2) return null;
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger><HistoryIcon />Earlier versions</DropdownMenuSubTrigger>
    <DropdownMenuSubContent className="max-h-96 w-72 overflow-y-auto">
      {page.versions.map(kept => <DropdownMenuItem key={kept.version} onClick={() => onVersion(kept.version)}>
        {"by" in kept ? <>{momentWords(kept.at)}<span className="ml-auto max-w-28 truncate text-muted-foreground">{kept.by}</span></> : <>Version {kept.version}<span className="ml-auto text-muted-foreground">{momentWords(kept.at)}</span></>}
        <CheckIcon className={kept.version === page.version ? undefined : "invisible"} />
      </DropdownMenuItem>)}
    </DropdownMenuSubContent>
  </DropdownMenuSub>;
}

/** Asks before something is gone for good. */
export function Deleting({ page, open, onOpenChange, onDeleted, more, children }: { page: Shareable; open: boolean; onOpenChange: (open: boolean) => void; onDeleted: () => void; more?: ReactNode; children: ReactNode }) {
  const { busy, error, run } = useWork();
  return <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>Delete "{page.title}"?</AlertDialogTitle><AlertDialogDescription>{children}{isShared(page) && ", for everyone who can open it"}.{more && <> {more}</>}</AlertDialogDescription></AlertDialogHeader>
      <FieldError>{error}</FieldError>
      <AlertDialogFooter>
        <AlertDialogCancel>Keep it</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(async () => {
          await send("DELETE", routeOf(page));
          onOpenChange(false);
          onDeleted();
        })}>Delete</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

/** What the page does by itself, and a way to install it, for everyone who can open it. Its owner also has what people uploaded and its versions here, and can delete it. */
export function PageMenu({ page, onVersion, onChanged, onDeleted }: { page: Page; onVersion: (version: number) => void; onChanged: () => void; onDeleted: () => void }) {
  const [deleting, setDeleting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [input, setInput] = useState<DataInput>();
  const [connecting, setConnecting] = useState(false);
  const [run, setRun] = useState<Runs>();
  const [reading, setReading] = useState(false);
  const [uploads, setUploads] = useState(false);
  const { failed } = useSchedule(page);
  const { owner, runs } = page, inputs = inputsOf(page), stores = new Map(runs.flatMap(({ store }) => store ? [[store.id, store.name] as const] : []));
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={failed ? "More. The last run failed" : "More"} className="relative max-md:size-10" />}>
        <MoreHorizontalIcon />{failed && <span className="absolute top-1 right-1 size-2 rounded-full bg-destructive max-md:top-2 max-md:right-2" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={runs.length ? "w-80" : "w-52"}>
        <Abilities page={page} onOpen={run => { setRun(run); setReading(true); }} />
        {inputs.map(input => <InputItem key={input.id} input={input} onOpen={() => { setInput(input); setConnecting(true); }} />)}
        {runs.length > 0 && <DropdownMenuSeparator />}
        {[...stores].map(([id, name]) => <DropdownMenuItem key={id} render={<Link href={`/databases/${id}`} />}><DatabaseIcon />{stores.size > 1 ? `Data: ${name}` : "Data"}</DropdownMenuItem>)}
        {page.uploads !== undefined && <DropdownMenuItem onClick={() => setUploads(true)}><ImagesIcon />Uploads<span className="ml-auto text-muted-foreground tabular-nums">{page.uploads.toLocaleString("en-GB")}</span></DropdownMenuItem>}
        <DropdownMenuItem onClick={() => setInstalling(true)}><DownloadIcon />Install as an app</DropdownMenuItem>
        {owner.me && <>
          <Versions page={page} onVersion={onVersion} />
          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}><Trash2Icon />Delete</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    <Install page={page} alone={owner.me && !isShared(page)} open={installing} onOpenChange={setInstalling} onChanged={onChanged} />
    <InputDialog input={input} open={connecting} onOpenChange={open => { setConnecting(open); if (!open) onChanged(); }} />
    <Ability run={run} open={reading} onOpenChange={setReading} />
    <Uploads page={page} open={uploads} onOpenChange={setUploads} />
    <Deleting page={page} open={deleting} onOpenChange={setDeleting} onDeleted={onDeleted} more={runs.some(({ stored }) => stored !== undefined) && <>What it keeps stays, under <Link href="/databases">Databases</Link>.{page.uploads ? " Its uploads go too." : ""}{inputs.length > 0 && " Nothing can be sent to it any more."}</>}>All its versions are gone after that</Deleting>
  </>;
}

/** Stands above an earlier version. */
export function EarlierVersion({ page, version = page.version, onVersion }: { page: Kept; version?: number; onVersion: (version: number) => void }) {
  const { busy, error, run } = useWork();
  const newest = page.versions[0]?.version ?? page.version;
  if (version === newest) return null;
  const at = page.versions.find(kept => kept.version === version)?.at;
  return <div className="flex flex-wrap items-center gap-2 border-b bg-muted/50 py-2 pr-2 pl-4 text-sm">
    <p className="mr-auto" role={error ? "alert" : undefined}>{error ?? (isDocument(page) ? `This is how it was: ${at ? inSentence(momentWords(at)) : "earlier"}.` : `You are looking at version ${version}.`)}</p>
    <Button size="sm" variant="ghost" onClick={() => onVersion(newest)}>Show the newest</Button>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
      const made = await send<Kept>("PATCH", routeOf(page), { bringBack: version });
      onVersion(made.version);
    })}>Use this version</Button>
  </div>;
}
