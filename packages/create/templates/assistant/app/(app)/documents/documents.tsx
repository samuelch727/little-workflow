"use client";

import { ChevronDownIcon, LockIcon, SearchIcon, UploadIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { PageHeader } from "@/components/app-shell";
import { AssistantMark } from "@/components/assistant-mark";
import { DocumentIcon } from "@/components/document-actions";
import { sharingOf } from "@/components/page-actions";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { assistant as name } from "@/lib/brand";
import { dayWords, inSentence } from "@/lib/dates";
import { documentFiles, kinds, type DocumentKind } from "@/lib/document-kinds";
import type { Document } from "@/lib/documents";
import { pickFiles } from "@/lib/pictures";
import { askOwn } from "@/lib/places";
import { send, useWork } from "@/lib/send";
import { upload } from "@/lib/upload";
import { cn } from "@/lib/utils";

/** A blank one of each kind that people begin themselves. */
const blank: [kind: DocumentKind, label: string, body: object][] = [
  ["word", "Word document", { word: {} }], ["sheet", "Excel workbook", { sheets: [{ name: "Sheet1" }] }], ["slides", "Slides", { slides: [{ title: "" }] }], ["markdown", "Markdown", { markdown: "" }],
];

export function Documents({ documents, search }: { documents: Document[]; search: string }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [over, setOver] = useState(false);
  const make = (body: object) => run(async () => { const { document } = await send<{ document: Document }>("POST", "/api/documents/new", { name: "Untitled", ...body }); router.push(document.url); });
  const add = async (files: File[]) => { if (files.length) await run(async () => {
    const made: Document[] = [], problems: string[] = [];
    for (const file of files) await upload(file).then(document => made.push(document), error => problems.push(files.length > 1 ? `${file.name}: ${(error as Error).message}` : (error as Error).message));
    if (made.length === 1 && files.length === 1) return router.push(made[0]!.url);
    router.refresh();
    if (problems.length) throw new Error(problems.join(" "));
  }); };
  const drop = {
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setOver(true); } },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setOver(false); },
    onDrop: (event: DragEvent) => { event.preventDefault(); setOver(false); void add([...event.dataTransfer.files]); },
  };
  const actions = <>
    <Button variant="outline" disabled={busy} aria-label="Upload" onClick={() => void pickFiles(documentFiles, true).then(add)}><UploadIcon /><span className="max-md:hidden">Upload</span></Button>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button disabled={busy} />}>New<ChevronDownIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">{blank.map(([kind, label, body]) => <DropdownMenuItem key={kind} className="max-md:h-10" onClick={() => void make(body)}><DocumentIcon kind={kind} className="size-4!" />{label}</DropdownMenuItem>)}</DropdownMenuContent>
    </DropdownMenu>
  </>;
  return <div className={cn("flex min-h-0 flex-1 flex-col", over && "bg-accent/60")} {...drop}>
    <PageHeader title="Documents" actions={actions} />
    {error && <p role="alert" className="border-b px-4 py-2.5 text-sm text-destructive md:px-6">{error}</p>}
    {!documents.length && !search ? <Nothing /> : <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl p-4 md:p-6">
        <Search search={search} />
        {documents.length === 0 && <p className="px-2 py-10 text-center text-muted-foreground">Nothing has "{search}" in it.</p>}
        <ul className="mt-4 divide-y">
          {documents.map(document => <li key={document.id}><Line document={document} /></li>)}
        </ul>
      </div>
    </div>}
  </div>;
}

function Line({ document: { url, title, kind, sharing, owner, updatedAt, by } }: { document: Document }) {
  const { label, icon: Icon } = sharingOf({ sharing, owner }), when = dayWords(updatedAt);
  return <Link href={url} className="flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 outline-none hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50">
    <DocumentIcon kind={kind} />
    <span className="grid min-w-0 flex-1 leading-snug"><span className="truncate font-medium">{title}</span>
      <span className="truncate text-xs text-muted-foreground md:hidden" suppressHydrationWarning>{kinds[kind].label}, {inSentence(when)}</span></span>
    <span className="flex w-36 shrink-0 items-center gap-1.5 text-sm text-muted-foreground max-md:w-auto">{sharing === "me" ? <LockIcon className="size-3.5" aria-label={label} /> : <Icon className="size-3.5" />}<span className="truncate max-md:hidden">{owner.me ? label : owner.name}</span></span>
    <span className="w-44 shrink-0 truncate text-right text-sm text-muted-foreground max-md:hidden" suppressHydrationWarning>{when}{by !== owner.name || !owner.me ? `, ${by}` : ""}</span>
  </Link>;
}

/** The list follows what the person types, a moment after. */
function Search({ search }: { search: string }) {
  const router = useRouter();
  const [text, setText] = useState(search);
  const asked = useRef(search);
  useEffect(() => {
    if (text === asked.current) return;
    const timer = setTimeout(() => { asked.current = text; router.replace(text ? `/documents?${new URLSearchParams({ search: text })}` : "/documents"); }, 250);
    return () => clearTimeout(timer);
  }, [text, router]);
  return <InputGroup className="h-10"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput type="search" aria-label="Search" placeholder="Search in names and in what they say" value={text} onChange={({ target }) => setText(target.value)} /></InputGroup>;
}

function Nothing() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">No documents yet</EmptyTitle>
      <EmptyDescription className="text-base">Drop a file here, begin a new one, or ask {name}:</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {([["word", "Write a one-page offer as a Word document."], ["sheet", "Make an Excel workbook for a monthly budget."], ["slides", "Make slides for a short team meeting."]] as const).map(([kind, text]) =>
        <Button key={kind} variant="outline" nativeButton={false} className="h-auto min-h-11 w-full justify-start gap-3 px-3 py-2 text-left whitespace-normal" render={<Link href={askOwn(text)} />}><DocumentIcon kind={kind} className="size-4" />{text}</Button>)}
    </EmptyContent>
  </Empty>;
}
