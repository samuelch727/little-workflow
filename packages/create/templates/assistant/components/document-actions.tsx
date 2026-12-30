"use client";

import { CheckIcon, CloudAlertIcon, CloudUploadIcon, CopyIcon, DownloadIcon, FileTextIcon, HashIcon, HistoryIcon, ImageIcon, MoreHorizontalIcon, PencilIcon, PresentationIcon, PrinterIcon, SheetIcon, StickyNoteIcon, Trash2Icon, type LucideIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ComponentProps } from "react";
import { useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { colorOf } from "@/components/office/live";
import { Deleting, Versions } from "@/components/page-actions";
import { PersonAvatar } from "@/components/person";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { DocumentKind } from "@/lib/document-kinds";
import type { Document } from "@/lib/documents";
import type { LiveStatus } from "@/lib/live/session";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

const icons: Record<DocumentKind, [icon: LucideIcon, color: string]> = {
  word: [FileTextIcon, "text-(--chart-5)"], sheet: [SheetIcon, "text-(--chart-2)"], slides: [PresentationIcon, "text-(--chart-3)"], markdown: [HashIcon, "text-(--chart-1)"], pdf: [StickyNoteIcon, "text-destructive"], picture: [ImageIcon, "text-(--chart-4)"],
};
export function DocumentIcon({ kind, className, ...props }: { kind: DocumentKind } & ComponentProps<LucideIcon>) {
  const [Icon, color] = icons[kind];
  return <Icon aria-hidden {...props} className={cn("size-5 shrink-0", color, className)} />;
}

/** Who else has the document open. The assistant is there while it changes something. */
export function Others({ status: { others, assistant } }: { status: LiveStatus }) {
  const { stone, name } = useWho();
  const people = [...new Map(others.map(here => [here.person, here])).values()], shown = people.slice(0, 4);
  if (!people.length && !assistant) return null;
  return <div className="flex items-center -space-x-1.5" role="group" aria-label={`Also here: ${[...people.map(({ name }) => name), ...assistant ? [name] : []].join(", ")}`}>
    {assistant && <span title={name} className="z-10 flex size-7 items-center justify-center rounded-full bg-background"><AssistantMark stone={stone} presence="working" className="size-6!" /></span>}
    {shown.map(({ person, name }) => <span key={person} title={name} className="rounded-full bg-background p-0.5 ring-2" style={{ "--tw-ring-color": colorOf(person) } as React.CSSProperties}><PersonAvatar name={name} size="sm" /></span>)}
    {people.length > shown.length && <span className="pl-3 text-xs text-muted-foreground">+{people.length - shown.length}</span>}
  </div>;
}

/** Whether everything is in the file. It says so only for a moment. */
export function Saved({ status: { state, saved, mayChange, problem } }: { status: LiveStatus }) {
  const [quiet, setQuiet] = useState(true);
  useEffect(() => {
    if (!saved) return setQuiet(false);
    const timer = setTimeout(() => setQuiet(true), 2500);
    return () => clearTimeout(timer);
  }, [saved]);
  if (state === "opening" || state === "gone") return null;
  const [Icon, words] = state === "away" ? [CloudAlertIcon, saved ? "No connection" : "No connection. It is kept here."] as const : problem ? [CloudAlertIcon, problem] as const : !saved ? [CloudUploadIcon, "Saving"] as const : [CheckIcon, "Saved"] as const;
  if (saved && !problem && state === "ready" && (quiet || !mayChange)) return null;
  return <span role="status" title={words} className={cn("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground", (problem || state === "away") && "text-(--waiting)")}><Icon className="size-3.5 shrink-0" /><span className={cn("truncate", problem || state === "away" ? "max-w-64 max-md:sr-only" : "max-md:sr-only")}>{words}</span></span>;
}

type Menu = { document: Document; onVersion: (version: number) => void; onChanged: () => void; onDeleted: () => void; onPrint?: () => void };

/** Everything else that a person does with a document as a whole. */
export function DocumentMenu({ document, onVersion, onChanged, onDeleted, onPrint }: Menu) {
  const router = useRouter();
  const [open, setOpen] = useState<"name" | "delete">();
  const [title, setTitle] = useState(document.title);
  const { busy, error, run } = useWork();
  const { id, mayChange, owner, versions } = document;
  return <>
    {/* Others save versions too, so the list is a new one each time. */}
    <DropdownMenu onOpenChange={open => { if (open) onChanged(); }}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {mayChange && <DropdownMenuItem onClick={() => { setTitle(document.title); setOpen("name"); }}><PencilIcon />Rename</DropdownMenuItem>}
        <DropdownMenuItem render={<a href={`/api/documents/${id}/file?download`} download={document.name} />}><DownloadIcon />Download</DropdownMenuItem>
        {onPrint && <DropdownMenuItem onClick={onPrint}><PrinterIcon />Print or save as PDF</DropdownMenuItem>}
        <DropdownMenuItem disabled={busy} onClick={() => void run(async () => {
          const { document: made } = await send<{ document: Document }>("POST", "/api/documents/new", { name: `${document.title} (copy)`, copy: id });
          router.push(made.url);
        })}><CopyIcon />Make a copy</DropdownMenuItem>
        {versions.length > 1 && <DropdownMenuSub>
          <DropdownMenuSubTrigger><HistoryIcon />Earlier versions</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-96 w-72 overflow-y-auto"><Versions page={document} onVersion={onVersion} /></DropdownMenuSubContent>
        </DropdownMenuSub>}
        {owner.me && <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onClick={() => setOpen("delete")}><Trash2Icon />Delete</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={open === "name"} onOpenChange={() => setOpen(undefined)}>
      <DialogContent>
        <DialogHeader><DialogTitle>Rename</DialogTitle></DialogHeader>
        <form className="contents" onSubmit={event => { event.preventDefault(); void run(async () => { await send("PATCH", `/api/documents/${id}`, { name: title }); setOpen(undefined); onChanged(); }); }}>
          <Input autoFocus aria-label="Name" value={title} onChange={({ target }) => setTitle(target.value)} onFocus={({ target }) => target.select()} />
          <FieldError>{error}</FieldError>
          <DialogFooter><Button type="submit" disabled={busy || !title.trim()}>Save</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Deleting page={document} open={open === "delete"} onOpenChange={() => setOpen(undefined)} onDeleted={onDeleted}>It and all its versions are gone after that</Deleting>
  </>;
}
