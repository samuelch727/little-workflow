"use client";

import { Building2Icon, CheckIcon, LockIcon, MoreHorizontalIcon, UsersIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { inSentence, momentWords } from "@/lib/dates";
import type { Document } from "@/lib/documents";
import type { Page } from "@/lib/pages";
import { sharings, type Sharing } from "@/lib/roles";
import { send, useWork } from "@/lib/send";

/** Who can open a page, in words. A team is called by the name of the page's owner's. */
export function sharingOf({ sharing, owner }: Pick<Page, "sharing" | "owner">) {
  return {
    me: { label: "Only me", who: "Nobody else can open it.", icon: LockIcon },
    team: { label: owner.team, who: "Everyone in your team.", icon: UsersIcon },
    all: { label: "Everyone", who: "The whole company.", icon: Building2Icon },
  }[sharing];
}

/** What a person keeps here: a page or a document. Both are shared and have versions in the same way. */
type Kept = Page | Document;
const isDocument = (kept: Kept): kept is Document => "kind" in kept;
const wordOf = (kept: Kept) => isDocument(kept) ? "document" : "page";
const routeOf = (kept: Kept) => `/api/${wordOf(kept)}s/${kept.id}`;

/** Says who can open it, and lets its owner change that. */
export function Share({ page, small, onChanged }: { page: Kept; onChanged: () => void; small?: boolean }) {
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(page.sharing);
  const [change, setChange] = useState(isDocument(page) && page.open);
  const { busy, error, run } = useWork();
  const { label, icon: Icon } = sharingOf(page);
  if (!page.owner.me) return null;
  return <>
    <Button variant={small ? "ghost" : "outline"} aria-label={`Share. Now: ${label}`} onClick={() => { setTo(page.sharing); setChange(isDocument(page) && page.open); setOpen(true); }}><Icon /><span className="max-md:hidden">{label}</span></Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>Who can open this {wordOf(page)}?</DialogTitle>{!isDocument(page) && <DialogDescription>Each person sees only the data they are allowed to see.</DialogDescription>}</DialogHeader>
        <RadioGroup aria-label={`Who can open this ${wordOf(page)}?`} value={to} onValueChange={value => setTo(value as Sharing)}>
          {sharings.map(sharing => {
            const { label, who, icon: Icon } = sharingOf({ ...page, sharing });
            return <FieldLabel key={sharing} htmlFor={`share-${sharing}`}>
              <Field orientation="horizontal">
                <Icon className="size-4 self-center text-muted-foreground" />
                <FieldContent><FieldTitle>{label}</FieldTitle><FieldDescription>{who}</FieldDescription></FieldContent>
                <RadioGroupItem value={sharing} id={`share-${sharing}`} />
              </Field>
            </FieldLabel>;
          })}
        </RadioGroup>
        {isDocument(page) && to !== "me" && <Field orientation="horizontal"><FieldLabel htmlFor="share-change" className="flex-1">They can change it</FieldLabel><Switch id="share-change" checked={change} onCheckedChange={setChange} /></Field>}
        <FieldError>{error}</FieldError>
        <DialogFooter><Button disabled={busy} onClick={() => void run(async () => {
          await send("PATCH", routeOf(page), { sharing: to, ...isDocument(page) && { open: change && to !== "me" } });
          setOpen(false);
          onChanged();
        })}>Save</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

/** The versions that are kept, in a menu. */
export function Versions({ page, onVersion }: { page: Kept; onVersion: (version: number) => void }) {
  return page.versions.map(kept => <DropdownMenuItem key={kept.version} onClick={() => onVersion(kept.version)}>
    {"by" in kept ? <>{momentWords(kept.at)}<span className="ml-auto max-w-28 truncate text-muted-foreground">{kept.by}</span></> : <>Version {kept.version}<span className="ml-auto text-muted-foreground">{momentWords(kept.at)}</span></>}
    <CheckIcon className={kept.version === page.version ? undefined : "invisible"} />
  </DropdownMenuItem>);
}

/** Asks before something is gone for good. */
export function Deleting({ page, open, onOpenChange, onDeleted, children }: { page: Kept; open: boolean; onOpenChange: (open: boolean) => void; onDeleted: () => void; children: ReactNode }) {
  const { busy, error, run } = useWork();
  return <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>Delete "{page.title}"?</AlertDialogTitle><AlertDialogDescription>{children}{page.sharing !== "me" && ", for everyone who can open it"}.</AlertDialogDescription></AlertDialogHeader>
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

/** The versions of the page, and how to delete it. Only its owner has this menu. */
export function PageMenu({ page, onVersion, onDeleted }: { page: Page; onVersion: (version: number) => void; onDeleted: () => void }) {
  const [deleting, setDeleting] = useState(false);
  if (!page.owner.me) return null;
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Versions and more" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Versions</DropdownMenuLabel>
          <Versions page={page} onVersion={onVersion} />
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Deleting page={page} open={deleting} onOpenChange={setDeleting} onDeleted={onDeleted}>All its versions {page.runs.some(({ stored }) => stored !== undefined) && "and what it keeps "}are gone after that</Deleting>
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
