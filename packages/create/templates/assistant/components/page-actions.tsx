"use client";

import { Building2Icon, CheckIcon, LockIcon, MoreHorizontalIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { momentWords } from "@/lib/dates";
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

type Props = { page: Page; onChanged: () => void };

/** Says who can open the page, and lets its owner change that. */
export function Share({ page, small, onChanged }: Props & { small?: boolean }) {
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(page.sharing);
  const { busy, error, run } = useWork();
  const { label, icon: Icon } = sharingOf(page);
  if (!page.owner.me) return null;
  return <>
    <Button variant={small ? "ghost" : "outline"} aria-label={`Share. Now: ${label}`} onClick={() => { setTo(page.sharing); setOpen(true); }}><Icon /><span className="max-md:hidden">{label}</span></Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>Who can open this page?</DialogTitle><DialogDescription>Each person sees only the data they are allowed to see.</DialogDescription></DialogHeader>
        <RadioGroup aria-label="Who can open this page?" value={to} onValueChange={value => setTo(value as Sharing)}>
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
        <FieldError>{error}</FieldError>
        <DialogFooter><Button disabled={busy} onClick={() => void run(async () => {
          await send("PATCH", `/api/pages/${page.id}`, { sharing: to });
          setOpen(false);
          onChanged();
        })}>Save</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

/** The versions of the page, and how to delete it. Only its owner has this menu. */
export function PageMenu({ page, onVersion, onDeleted }: { page: Page; onVersion: (version: number) => void; onDeleted: () => void }) {
  const [deleting, setDeleting] = useState(false);
  const { busy, error, run } = useWork();
  if (!page.owner.me) return null;
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Versions and more" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Versions</DropdownMenuLabel>
          {page.versions.map(({ version, at }) => <DropdownMenuItem key={version} onClick={() => onVersion(version)}>
            Version {version}<span className="ml-auto text-muted-foreground">{momentWords(at)}</span>
            <CheckIcon className={version === page.version ? undefined : "invisible"} />
          </DropdownMenuItem>)}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <AlertDialog open={deleting} onOpenChange={setDeleting}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete "{page.title}"?</AlertDialogTitle>
          <AlertDialogDescription>All its versions {page.runs.some(({ stored }) => stored !== undefined) && "and what it keeps "}are gone after that{page.sharing !== "me" && ", for everyone who can open it"}.</AlertDialogDescription>
        </AlertDialogHeader>
        <FieldError>{error}</FieldError>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(async () => {
            await send("DELETE", `/api/pages/${page.id}`);
            setDeleting(false);
            onDeleted();
          })}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

/** Stands above an earlier version. */
export function EarlierVersion({ page, onVersion }: { page: Page; onVersion: (version: number) => void }) {
  const { busy, error, run } = useWork();
  const newest = page.versions[0]?.version ?? page.version;
  if (page.version === newest) return null;
  return <div className="flex flex-wrap items-center gap-2 border-b bg-muted/50 py-2 pr-2 pl-4 text-sm">
    <p className="mr-auto" role={error ? "alert" : undefined}>{error ?? `You are looking at version ${page.version}.`}</p>
    <Button size="sm" variant="ghost" onClick={() => onVersion(newest)}>Show the newest</Button>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
      const { version } = await send<Page>("PATCH", `/api/pages/${page.id}`, { bringBack: page.version });
      onVersion(version);
    })}>Use this version</Button>
  </div>;
}
