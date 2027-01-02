"use client";

import type { FileUIPart } from "ai";
import { FileIcon, FileSpreadsheetIcon, FileTextIcon, ImageIcon, LoaderIcon, PaperclipIcon, PresentationIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { DocumentIcon } from "@/components/document-actions";
import { showBeside, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { documentKind, kinds, notHere, titleOf } from "@/lib/document-kinds";
import type { Named } from "@/lib/document-links";
import type { Document } from "@/lib/documents";
import { isPicture, kindOf } from "@/lib/files";
import { cn } from "@/lib/utils";
import type { AddedFile } from "./add-files";

const icons: Record<string, typeof FileIcon> = { Picture: ImageIcon, Spreadsheet: FileSpreadsheetIcon, Table: FileSpreadsheetIcon, Slides: PresentationIcon, File: FileIcon };

/** A file as a small card: what it is called, and under that what kind it is. */
function Card({ file, note, problem, busy }: { file: { mediaType: string; filename?: string }; note?: string; problem?: boolean; busy?: boolean }) {
  const opens = documentKind(file.filename ?? ""), kind = opens ? kinds[opens].label : kindOf(file);
  const Icon = icons[kind] ?? FileTextIcon;
  return <>
    <span className={cn("swap size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground *:size-4.5", problem && "bg-destructive/10 text-destructive")}>
      {opens && !problem ? <DocumentIcon kind={opens} data-off={busy || undefined} /> : <Icon data-off={busy || undefined} />}<LoaderIcon data-off={!busy || undefined} className="animate-spin" />
    </span>
    <span className="grid min-w-0 text-left text-[13px] leading-snug">
      <span className="truncate font-medium">{file.filename ?? kind}</span>
      <span className={cn("text-muted-foreground", problem ? "text-destructive" : "truncate")}>{note ?? kind}</span>
    </span>
  </>;
}

/** The files that go with the next message, above the words. */
export function AddedFiles({ files, onRemove }: { files: AddedFile[]; onRemove: (id: number) => void }) {
  if (!files.length) return null;
  return <ul aria-label="Files to send" className="flex cursor-default flex-wrap gap-2 px-3 pt-3">
    {files.map(({ id, address, part, document, problem, ...file }) => {
      const busy = !part && !document && !problem;
      return <li key={id} className="arrive relative max-w-full">
        {isPicture(file) && !problem
          ? <span className="swap size-14 place-items-center overflow-hidden rounded-xl bg-muted inset-ring inset-ring-border">
            <img src={address} alt={file.filename} className={cn("size-14 object-cover transition-opacity duration-200", busy && "opacity-40")} />
            <LoaderIcon aria-label="On its way" data-off={!busy || undefined} className="size-4.5 animate-spin" />
          </span>
          : <span className="flex min-h-14 max-w-64 items-center gap-2.5 rounded-xl py-2 pr-7 pl-2.5 inset-ring inset-ring-border"><Card file={file} note={problem} problem={!!problem} busy={busy} /></span>}
        <Button type="button" size="icon-xs" aria-label={`Remove ${file.filename}`} onClick={() => onRemove(id)}
          className="absolute -top-1.5 -right-1.5 size-5 rounded-full shadow-raised after:absolute after:-inset-2.5 [&_svg]:size-3!"><XIcon /></Button>
      </li>;
    })}
  </ul>;
}

/** Opens the file picker, and on a phone the camera and the photos too. */
export function AddFilesButton({ onAdd }: { onAdd: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input ref={input} type="file" multiple hidden onChange={event => {
      onAdd([...event.target.files ?? []]);
      // So the same file can be picked again.
      event.target.value = "";
    }} />
    <Button type="button" variant="ghost" size="icon" aria-label="Add files" title="Add files" className="relative rounded-lg text-muted-foreground after:absolute after:-inset-1.5 active:scale-95" onClick={() => input.current?.click()}><PaperclipIcon /></Button>
  </>;
}

const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files");

/** Takes what the person drops anywhere on the page. The browser would open such a file in place of the app. */
export function DropFiles({ onAdd }: { onAdd: (files: File[]) => void }) {
  const { name } = useWho();
  const [over, setOver] = useState(false);
  const add = useRef(onAdd);
  add.current = onAdd;
  useEffect(() => {
    const gone = new AbortController();
    // Going from one thing on the page to the next is an enter and a leave.
    let inside = 0;
    const on = (type: "dragenter" | "dragover" | "dragleave" | "drop", act: (event: DragEvent) => void) =>
      window.addEventListener(type, event => { if (hasFiles(event)) act(event); }, { signal: gone.signal });
    on("dragenter", () => { inside++; setOver(true); });
    on("dragleave", () => { if (!--inside) setOver(false); });
    on("dragover", event => event.preventDefault());
    on("drop", event => {
      event.preventDefault();
      inside = 0;
      setOver(false);
      add.current([...event.dataTransfer!.files]);
    });
    return () => gone.abort();
  }, []);
  return over && <div className="pointer-events-none absolute inset-2 z-20 grid animate-in place-items-center rounded-2xl border-2 border-dashed border-ring bg-background/85 duration-150 fade-in">
    <p className="flex items-center gap-2 text-base font-medium"><PaperclipIcon className="size-5 text-muted-foreground" />Give it to {name}</p>
  </div>;
}

/** The files of a message that was sent. With `start` they stand on the left, as what the assistant gave a helper does. */
export function SentFiles({ chat, files, start = false }: { chat: string; files: FileUIPart[]; start?: boolean }) {
  return <ul aria-label="Files" className={cn("flex max-w-full flex-wrap items-end gap-2", !start && "justify-end")}>
    {files.map((file, index) => <li key={index} className="max-w-full">{isPicture(file) ? <Picture chat={chat} file={file} alone={files.length === 1} /> : <Sent chat={chat} file={file} />}</li>)}
  </ul>;
}

/** Its height is known before it is here, so nothing under it jumps. */
function Picture({ chat, file, alone }: { chat: string; file: FileUIPart; alone: boolean }) {
  const { assistant } = useAssistant();
  const [address, setAddress] = useState<string>();
  const [gone, setGone] = useState(false);
  useEffect(() => { assistant.addressOf(chat, file).then(setAddress, () => setGone(true)); }, [assistant, chat, file.url]);
  const box = cn("block overflow-hidden rounded-2xl bg-muted inset-ring inset-ring-border", alone ? "h-52 min-w-32" : "size-28");
  if (gone) return <Frame><Card file={file} note="It could not be loaded." /></Frame>;
  if (!address) return <span role="status" aria-label="Loading" className={box} />;
  return <a href={address} target="_blank" className={cn(box, "outline-none focus-visible:ring-3 focus-visible:ring-ring/50")}>
    <img src={address} alt={file.filename ?? "Picture"} className={cn("size-full animate-in duration-200 fade-in", alone ? "object-contain" : "object-cover")} />
  </a>;
}

const frame = "flex min-h-14 max-w-72 items-center gap-2.5 rounded-xl py-2 pr-3.5 pl-2.5 inset-ring inset-ring-border";
const Frame = ({ children }: { children: ReactNode }) => <span className={frame}>{children}</span>;

/** A click opens it beside the conversation, as a document that is kept from then on. What can't be opened here is saved on the person's computer. */
function Sent({ chat, file }: { chat: string; file: FileUIPart }) {
  const { assistant } = useAssistant();
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const opens = !notHere(file.filename ?? "");
  async function open() {
    setBusy(true);
    try {
      if (opens) return showBeside("document", (await assistant.keepFile(chat, file)).id);
      const link = Object.assign(document.createElement("a"), { href: await assistant.addressOf(chat, file), download: file.filename ?? "" });
      link.click();
      setGone(false);
    } catch {
      setGone(true);
    } finally {
      setBusy(false);
    }
  }
  return <button type="button" aria-label={`${opens ? "Open" : "Save"} ${file.filename ?? "the file"}`} disabled={busy} onClick={() => void open()} className={cn(frame, "outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50")}>
    <Card file={file} busy={busy} note={gone ? "It could not be loaded." : undefined} />
  </button>;
}

/** The documents that went along with a message. */
export function SentDocuments({ documents }: { documents: Named[] }) {
  const beside = useBeside();
  return <ul aria-label="Documents" className="flex max-w-full flex-wrap justify-end gap-2">
    {documents.map(({ id, name }) => {
      const kind = documentKind(name), open = beside?.kind === "document" && beside.id.startsWith(id);
      return <li key={id} className="max-w-full"><button type="button" aria-pressed={open} aria-label={`Open ${titleOf(name)}`} onClick={() => showBeside("document", id)} className={cn(frame, "bg-card outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50", open && "inset-ring-assistant")}>
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted">{kind ? <DocumentIcon kind={kind} /> : <FileIcon className="size-4.5" />}</span>
        <span className="grid min-w-0 text-left text-[13px] leading-snug"><span className="truncate font-medium">{titleOf(name)}</span><span className="text-muted-foreground">{kind ? kinds[kind].label : "Document"}</span></span>
      </button></li>;
    })}
  </ul>;
}

/** The document beside the conversation goes along with the next message, so that the person can say "it". */
export function AboutDocument({ document: { kind, title }, onRemove }: { document: Pick<Document, "kind" | "title">; onRemove: () => void }) {
  return <p className="flex cursor-default px-3 pt-3"><span className="arrive flex h-8 max-w-full items-center gap-2 rounded-lg bg-muted/60 pr-1 pl-2 text-[13px] inset-ring inset-ring-border">
    <DocumentIcon kind={kind} className="size-4" /><span className="truncate font-medium">{title}</span>
    <Button type="button" variant="ghost" size="icon-xs" aria-label={`Write without ${title}`} className="relative size-6 text-muted-foreground after:absolute after:-inset-1.5" onClick={onRemove}><XIcon /></Button>
  </span></p>;
}
