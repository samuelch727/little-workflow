"use client";

import { defineComponent, useControlled } from "@little-ui/react";
import { CameraIcon, ChevronLeftIcon, ChevronRightIcon, DownloadIcon, FileIcon, FileTextIcon, PaperclipIcon, PlusIcon, RotateCwIcon, XIcon } from "lucide-react";
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { fileInputSpec, filesSpec } from "@/agents/assistant/page-files";
import { inSentence, momentWords, sizeWords } from "@/lib/dates";
import { mostBytes } from "@/lib/document-kinds";
import { fileAddress, filesIn, kindOfFile, type FileRef } from "@/lib/page-file-refs";
import type { Uploaded } from "@/lib/page-files";
import { send } from "@/lib/send";
import { addressOf, again, isTooLarge, upload, useUploads, type Upload } from "@/lib/page-uploads";
import { cn } from "@/lib/utils";

// What people put into a page: the field for it, how the page shows it, and all of it together in the menu of the page.

/** The page that an interface is in. In a chat there is none, and then nobody can put a file into it. */
export const InPage = createContext<string | undefined>(undefined);

const focus = "outline-none focus-visible:ring-3 focus-visible:ring-ring/50";
const isPicture = (file: FileRef) => kindOfFile(file) === "picture";
const IconOf = ({ file, className }: { file: FileRef; className?: string }) => { const Icon = kindOfFile(file) ? FileTextIcon : FileIcon; return <Icon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />; };
const Picture = ({ file, src = addressOf(file.id), className }: { file: FileRef; src?: string; className?: string }) => <img src={src} alt={file.name} loading="lazy" draggable={false} className={cn("size-full bg-muted object-cover", className)} />;

/** The field for files. Each goes to the app at once, and the page gets its name. */
export const fileInput = defineComponent(fileInputSpec, function FileInput({ label, value, photos, single, original, description, disabled, onChange }) {
  const page = useContext(InPage), name = useId(), picker = useRef<HTMLInputElement>(null), uploads = useUploads();
  // The list goes to the page's own code and back as text, so that an answer is known again.
  const [text, setText] = useControlled(value && JSON.stringify(value), "[]", onChange && ((text: string) => onChange(JSON.parse(text))));
  const [problem, setProblem] = useState<string>();
  const files = filesIn(text), isOff = disabled || !page, change = (files: FileRef[]) => setText(JSON.stringify(files));
  const add = (picked: File[]) => {
    const large = picked.find(isTooLarge), other = photos && picked.find(({ type, name }) => !type.startsWith("image/") && !/\.hei[cf]$/iu.test(name));
    setProblem(large ? `${large.name} is too large. A file can have ${mostBytes / 1_000_000} MB.` : other ? `${other.name} is no photo.` : undefined);
    const good = picked.filter(file => !isTooLarge(file) && (!photos || file !== other)).slice(single ? -1 : 0);
    if (good.length) change([...single ? [] : files, ...good.map(file => upload(page!, file, { original }))]);
  };
  const remove = (file: FileRef) => change(files.filter(({ id }) => id !== file.id));
  const going = files.flatMap(({ id }) => uploads.get(id) ?? []), failed = files.filter(({ id }) => uploads.get(id)?.failed);
  const were = going.reduce((sum, { was }) => sum + was, 0), are = going.reduce((sum, { was, size = was }) => sum + size, 0);
  const said = problem ?? (failed.length ? `${failed.length === 1 ? failed[0]!.name : `${failed.length} files`} did not get through.` : undefined);
  const empty = photos ? <><CameraIcon className="size-4" />{single ? "Take or choose a photo" : "Take or choose photos"}</> : <><PaperclipIcon className="size-4" />{single ? "Add a file" : "Add files"}</>;
  return <div role="group" aria-labelledby={label && name} className={cn("grid w-full min-w-0 gap-2", disabled && "opacity-50")}
    onDragOver={event => { if (!isOff) event.preventDefault(); }} onDrop={event => { if (isOff) return; event.preventDefault(); add([...event.dataTransfer.files]); }}>
    {label && <span id={name} className="text-sm font-medium">{label}</span>}
    <input ref={picker} type="file" accept={photos ? "image/*" : undefined} multiple={!single} hidden tabIndex={-1} aria-label={label ?? "Files"} disabled={isOff} onChange={event => { const picked = [...event.target.files ?? []]; event.target.value = ""; add(picked); }} />
    {photos && files.length > 0 ? <ul className="grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2">
      {files.map(file => <li key={file.id} className="relative aspect-square overflow-hidden rounded-lg shadow-raised">
        <Going file={file} upload={uploads.get(file.id)} />
        {!isOff && <button type="button" aria-label={`Remove ${file.name}`} onClick={() => remove(file)} className={cn("group/remove absolute top-0 right-0 grid size-10 place-items-start justify-end rounded-lg p-1.5", focus)}><span className="grid size-5 place-items-center rounded-full bg-black/60 text-white group-hover/remove:bg-black/80"><XIcon className="size-3" /></span></button>}
      </li>)}
      {!single && !isOff && <li><button type="button" aria-label="Add photos" onClick={() => picker.current!.click()} className={cn("grid aspect-square w-full place-items-center rounded-lg border border-dashed border-input text-muted-foreground hover:bg-muted/50", focus)}><PlusIcon className="size-5" /></button></li>}
    </ul> : <>
      {files.length > 0 && <ul className="grid gap-1.5">{files.map(file => <li key={file.id} className="relative flex h-11 items-center gap-2.5 overflow-hidden rounded-lg pr-1 pl-3 text-sm shadow-raised">
        <IconOf file={file} /><span className="min-w-0 flex-1 truncate">{file.name}</span><span className="text-muted-foreground tabular-nums">{sizeWords(uploads.get(file.id)?.size ?? file.size)}</span>
        {!isOff && <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${file.name}`} onClick={() => remove(file)}><XIcon /></Button>}
        <Progress upload={uploads.get(file.id)} />
      </li>)}</ul>}
      {!(single && files.length) && <button type="button" disabled={isOff} onClick={() => picker.current!.click()} className={cn("flex items-center justify-center gap-2 rounded-lg border border-dashed border-input text-sm text-muted-foreground not-disabled:hover:bg-muted/50", photos ? "min-h-20" : "min-h-11", focus)}>{empty}</button>}
    </>}
    {said ? <p role="alert" className="flex items-center gap-2 text-[13px] text-destructive">{said}{!problem && <Button type="button" variant="outline" size="xs" onClick={() => failed.forEach(({ id }) => again(id))}><RotateCwIcon />Try again</Button>}</p>
      : photos && were > are * 1.1 ? <p className="text-[13px] text-muted-foreground tabular-nums">{sizeWords(were)}, sent as {sizeWords(are)}</p> : null}
    {!page ? <p className="text-sm text-muted-foreground">Files go into it once it is saved as a page.</p> : description && <p className="text-sm text-muted-foreground">{description}</p>}
  </div>;
});

/** A photo in the field. Its own copy is there before the app has it. */
function Going({ file, upload }: { file: FileRef; upload?: Upload }) {
  const src = upload ? upload.shown : fileAddress(file.id);
  return <>
    {src ? <Picture file={file} src={src} className={cn("transition-opacity", upload?.failed && "opacity-40")} /> : upload && upload.size === undefined ? <Skeleton className="size-full rounded-none" /> : <span className="grid size-full place-items-center bg-muted p-2 text-center text-xs text-muted-foreground"><span className="line-clamp-3 wrap-anywhere">{file.name}</span></span>}
    <Progress upload={upload} />
  </>;
}
const Progress = ({ upload }: { upload?: Upload }) => upload && !upload.failed && upload.done < 1
  ? <span role="progressbar" aria-label="Sending" aria-valuenow={Math.round(upload.done * 100)} className="absolute inset-x-0 bottom-0 h-1 bg-black/20"><span className="block h-full bg-primary transition-[width] duration-200" style={{ width: `${Math.max(4, upload.done * 100)}%` }} /></span> : null;

/** What is in a list of files, as the page shows it. */
export const files = defineComponent(filesSpec, function Files({ files: given, large }) {
  const files = filesIn(given), [open, setOpen] = useState<FileRef>();
  if (!files.length) return null;
  return <>
    <ul className={large ? "grid w-full grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-3" : "flex max-w-full flex-wrap gap-2"}>{files.map(file => <li key={file.id} className="min-w-0">
      {isPicture(file) ? <Thumb file={file} onOpen={() => setOpen(file)} className={large ? "block aspect-square w-full" : "block size-14"} /> : <Named file={file} onOpen={() => setOpen(file)} />}
    </li>)}</ul>
    <Viewer files={files} open={open} onOpen={setOpen} />
  </>;
});

function Thumb({ file, onOpen, className }: { file: FileRef; onOpen: () => void; className?: string }) {
  // A photo that was picked a moment ago is not in the app yet, and its copy here is still being made.
  const upload = useUploads().get(file.id);
  return <button type="button" aria-label={`Open ${file.name}`} onClick={onOpen} className={cn("overflow-hidden rounded-lg shadow-raised", focus, className)}>{upload && !upload.shown ? <Skeleton className="size-full rounded-none" /> : <Picture file={file} />}</button>;
}

/** A PDF opens here. Everything else the browser only takes along. */
function Named({ file, onOpen }: { file: FileRef; onOpen: () => void }) {
  const look = cn("flex h-14 max-w-60 items-center gap-2.5 rounded-lg px-3 text-left text-sm shadow-raised hover:bg-muted/50", focus);
  const inside = <><IconOf file={file} /><span className="grid min-w-0"><span className="truncate">{file.name}</span>{file.size > 0 && <span className="text-[13px] text-muted-foreground">{sizeWords(file.size)}</span>}</span></>;
  return kindOfFile(file) === "pdf" ? <button type="button" aria-label={`Open ${file.name}`} onClick={onOpen} className={look}>{inside}</button> : <a href={fileAddress(file.id, true)} download={file.name} aria-label={`Download ${file.name}`} className={look}>{inside}</a>;
}

/** One file, large, with the others of its list beside it. */
function Viewer({ files, open, onOpen }: { files: FileRef[]; open?: FileRef; onOpen: (file?: FileRef) => void }) {
  const shown = files.filter(file => isPicture(file) || kindOfFile(file) === "pdf"), at = shown.findIndex(({ id }) => id === open?.id);
  // While it closes, it shows what it showed last.
  const [last, setLast] = useState(open);
  if (open && last !== open) setLast(open);
  const go = (by: number) => onOpen(shown[(at + by + shown.length) % shown.length]);
  return <Dialog open={open !== undefined} onOpenChange={isOpen => { if (!isOpen) onOpen(undefined); }}>
    <DialogContent showCloseButton={false} className="flex max-h-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl" onKeyDown={event => { const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key]; if (by && shown.length > 1) go(by); }}>
      <DialogHeader className="flex-row items-center gap-1 border-b p-2 pl-4">
        <DialogTitle className="min-w-0 flex-1 truncate text-sm">{last?.name}</DialogTitle>
        {shown.length > 1 && <><Button variant="ghost" size="icon" aria-label="Previous file" onClick={() => go(-1)}><ChevronLeftIcon /></Button><span className="text-[13px] text-muted-foreground tabular-nums">{at + 1} of {shown.length}</span><Button variant="ghost" size="icon" aria-label="Next file" onClick={() => go(1)}><ChevronRightIcon /></Button></>}
        {last && <Button variant="ghost" size="icon" aria-label="Download" nativeButton={false} render={<a href={fileAddress(last.id, true)} download={last.name} />}><DownloadIcon /></Button>}
        <Button variant="ghost" size="icon" aria-label="Close" onClick={() => onOpen(undefined)}><XIcon /></Button>
      </DialogHeader>
      <div className="grid min-h-40 flex-1 grid-cols-1 place-items-center overflow-y-auto bg-muted/50">
        {last && (isPicture(last) ? <img key={last.id} src={addressOf(last.id)} alt={last.name} className="max-h-[75dvh] max-w-full object-contain" /> : <Pdf key={last.id} file={last} />)}
      </div>
    </DialogContent>
  </Dialog>;
}

/** Its first pages, and the others when somebody wants them. */
function Pdf({ file }: { file: FileRef }) {
  const [pages, setPages] = useState<string[]>([]), [count, setCount] = useState<number>(), [most, setMost] = useState(5), [problem, setProblem] = useState(false);
  useEffect(() => {
    let left = false;
    void (async () => {
      const response = await fetch(addressOf(file.id));
      if (!response.ok) throw new Error(String(response.status));
      const pdf = await (await import("./looking/pdf")).pdfPages(new Uint8Array(await response.arrayBuffer()));
      try {
        setCount(pdf.count);
        for (let number = 1; number <= Math.min(most, pdf.count) && !left; number++) {
          const picture = (await pdf.page(number)).toDataURL("image/png");
          if (!left) setPages(pages => pages.length < number ? [...pages, picture] : pages);
        }
      } finally { pdf.close?.(); }
    })().catch(() => { if (!left) setProblem(true); });
    return () => { left = true; };
  }, [file.id, most]);
  return <div className="grid w-full max-w-2xl gap-3 p-3">
    {pages.map((page, at) => <img key={at} src={page} alt={`Page ${at + 1} of ${file.name}`} className="w-full rounded-sm bg-white shadow-raised" />)}
    {problem ? <p className="p-6 text-center text-sm text-muted-foreground">It can't be shown here. Download it to open it.</p> : pages.length < Math.min(most, count ?? 1) && <Skeleton className="aspect-[1/1.4] w-full rounded-sm" />}
    {count !== undefined && count > most && <Button variant="outline" className="justify-self-center" onClick={() => setMost(most + 20)}>Show more</Button>}
  </div>;
}

/** Everything that people put into a page, for whoever it belongs to. */
export function Uploads({ page, open, onOpenChange }: { page: { id: string; title: string }; open: boolean; onOpenChange: (open: boolean) => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="flex max-h-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">{open && <AllIn page={page} />}</DialogContent>
  </Dialog>;
}

function AllIn({ page: { id } }: { page: { id: string } }) {
  const [all, setAll] = useState<Uploaded[]>(), [problem, setProblem] = useState<string>(), [open, setOpen] = useState<FileRef>(), [most, setMost] = useState(100);
  useEffect(() => { send<Uploaded[]>("GET", `/api/pages/${id}/files`).then(setAll, (error: Error) => setProblem(error.message)); }, [id]);
  const note = (words: ReactNode) => <p className="p-6 text-center text-sm text-muted-foreground">{words}</p>;
  return <>
    <DialogHeader className="flex-row items-center gap-2 border-b py-2.5 pr-12 pl-4">
      <DialogTitle className="flex-1">Uploads{all && all.length > 0 && <span className="ml-2 text-sm font-normal text-muted-foreground tabular-nums">{all.length === 1 ? "1 file" : `${all.length.toLocaleString("en-GB")} files`}, {sizeWords(all.reduce((sum, { size }) => sum + size, 0))}</span>}</DialogTitle>
      {all && all.length > 0 && <Button variant="outline" size="sm" nativeButton={false} render={<a href={`/api/pages/${id}/files?download`} download />}><DownloadIcon />Download all</Button>}
    </DialogHeader>
    {problem ? note(problem) : !all ? <div className="grid gap-3 p-4">{[0, 1, 2].map(row => <Skeleton key={row} className="h-11" />)}</div> : !all.length ? note("Nothing yet.") : <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2">
      <ul className="divide-y">{all.slice(0, most).map(file => <li key={file.id} className="flex items-center gap-3 py-2.5 text-sm">
        {isPicture(file) ? <Thumb file={file} onOpen={() => setOpen(file)} className="size-11 shrink-0" /> : <FileButton file={file} onOpen={() => setOpen(file)} />}
        <div className="min-w-0 flex-1"><p className="truncate">{file.name}</p><p className="truncate text-[13px] text-muted-foreground">{file.by ?? "Somebody who left"}, {inSentence(momentWords(file.at))}</p></div>
        <span className="text-muted-foreground tabular-nums">{sizeWords(file.size)}</span>
      </li>)}</ul>
      {all.length > most && <Button variant="outline" size="sm" className="mx-auto my-2 flex" onClick={() => setMost(most + 100)}>Show more</Button>}
    </div>}
    {all && <Viewer files={all} open={open} onOpen={setOpen} />}
  </>;
}

function FileButton({ file, onOpen }: { file: FileRef; onOpen: () => void }) {
  const look = cn("grid size-11 shrink-0 place-items-center rounded-lg bg-muted/50 shadow-raised", focus);
  return kindOfFile(file) === "pdf" ? <button type="button" aria-label={`Open ${file.name}`} onClick={onOpen} className={look}><IconOf file={file} /></button> : <a href={fileAddress(file.id, true)} download={file.name} aria-label={`Download ${file.name}`} className={look}><IconOf file={file} /></a>;
}
