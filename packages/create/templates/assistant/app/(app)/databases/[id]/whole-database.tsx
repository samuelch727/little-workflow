"use client";

import { CheckIcon, CopyIcon, DatabaseIcon, DownloadIcon, HistoryIcon, MessageCircleIcon, MoreHorizontalIcon, PencilIcon, PlugIcon, SearchIcon, Trash2Icon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/app-shell";
import { Changes } from "@/components/changes";
import { Deleting, Share } from "@/components/page-actions";
import { PersonAvatar } from "@/components/person";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { assistant as name } from "@/lib/brand";
import type { Database, Rows } from "@/lib/databases";
import { inSentence, isMoment, momentWords } from "@/lib/dates";
import { fileNames } from "@/lib/page-file-refs";
import { askOwn } from "@/lib/places";
import type { Login } from "@/lib/postgres";
import { send, useWork } from "@/lib/send";
import type { Past, Row, Table } from "@/lib/store";
import { cn } from "@/lib/utils";

const past = " history";

export function WholeDatabase({ database, tables }: { database: Database; tables: Table[] }) {
  const router = useRouter();
  const { id, title, owner, pages } = database;
  const [shown, setShown] = useState(tables[0]?.name ?? past);
  const [words, setWords] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(words), 250);
    return () => clearTimeout(timer);
  }, [words]);
  const table = tables.find(({ name }) => name === shown);
  // What is here changes while somebody looks at it, and the names of the tables do so too.
  useEffect(() => {
    const again = () => { if (document.visibilityState === "visible") router.refresh(); };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [router]);
  return <div className="flex min-h-0 flex-1 flex-col">
    <PageHeader title={<span className="flex items-center gap-2"><DatabaseIcon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" /><span className="truncate">{title}</span></span>} note={(!owner.me || pages.length > 0) && <>{!owner.me && `By ${owner.name}`}{!owner.me && pages.length > 0 && ", "}{pages.length > 0 && <>{owner.me ? "From" : "from"} the page{pages.length > 1 && "s"} {pages.map(({ id, title }, at) => <Fragment key={id}>{at > 0 && ", "}<Link href={`/pages/${id}`} className="underline underline-offset-2 hover:text-foreground">{title}</Link></Fragment>)}</>}</>} actions={<>
      <Menu database={database} />
      <Share page={database} onChanged={() => router.refresh()} />
      <Button aria-label={`Ask ${name}`} nativeButton={false} render={<Link href={askOwn(`In the database "${title}": `)} />}><MessageCircleIcon /><span className="max-md:hidden">Ask {name}</span></Button>
    </>} />
    <div className="flex items-center gap-3 border-b px-4 py-2.5 max-md:flex-col max-md:items-stretch md:px-6">
      <Tabs value={shown} onValueChange={setShown} className="min-w-0 overflow-x-auto"><TabsList>
        {tables.map(({ name, rows }) => <TabsTrigger key={name} value={name} className="px-2.5">{name}<span className="text-xs font-normal text-muted-foreground tabular-nums">{rows.toLocaleString("en-GB")}</span></TabsTrigger>)}
        <TabsTrigger value={past} className="px-2.5"><HistoryIcon />History</TabsTrigger>
      </TabsList></Tabs>
      <InputGroup className="h-9 md:ml-auto md:w-64"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput type="search" aria-label="Search" placeholder="Search" value={words} onChange={({ target }) => setWords(target.value)} /></InputGroup>
    </div>
    <div className="min-h-0 flex-1 overflow-auto" key={shown}>
      {table ? <TableRows id={id} table={table} search={search} /> : <History id={id} search={search} />}
    </div>
  </div>;
}

/** Loads a part at a time, and begins again with other words. Only the last thing that was asked for counts. */
function useParts<Part, Item>(path: (last: Item[]) => string, from: string, items: (part: Part) => Item[]) {
  const [state, setState] = useState<{ last?: Part; items: Item[] }>({ items: [] });
  const { busy, error, run } = useWork();
  const asked = useRef(0);
  const load = (before: Item[]) => run(async () => {
    const mine = ++asked.current, last = await send<Part>("GET", path(before));
    if (mine === asked.current) setState({ last, items: [...before, ...items(last)] });
  });
  useEffect(() => { void load([]); }, [from]);
  return { ...state, busy, error, more: () => load(state.items) };
}

function TableRows({ id, table: { name, rows: count, columns: known }, search }: { id: string; table: Table; search: string }) {
  const { last, items: rows, busy, error, more } = useParts<Rows, Row>(rows => `/api/databases/${id}/rows?${new URLSearchParams({ table: name, search, from: String(rows.length) })}`, `${search} ${count}`, ({ rows }) => rows);
  if (!last) return <Waiting error={error} />;
  const columns = last.columns.map(column => ({
    column, moment: isMoment(rows.map(row => row[column])), number: rows.some(row => typeof row[column] === "number") && rows.every(row => row[column] === null || typeof row[column] === "number"), key: known.find(({ name }) => name === column)?.key,
  }));
  if (!rows.length) return <Nothing search={search} />;
  return <>
    <table className="w-full text-sm">
      <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--border)]"><TableRow className="hover:bg-transparent">
        {columns.map(({ column, number, moment }) => <TableHead key={column} className={cn("first:pl-4 last:pr-4 md:first:pl-6 md:last:pr-6", number && !moment && "text-right")}>{column}</TableHead>)}
      </TableRow></TableHeader>
      <TableBody>
        {rows.map((row, at) => <TableRow key={at}>
          {columns.map(({ column, number, moment, key }) => <TableCell key={column} title={fileNames(row[column]) || String(row[column] ?? "")} className={cn("max-w-80 truncate first:pl-4 last:pr-4 md:first:pl-6 md:last:pr-6", number && !moment && "text-right tabular-nums", key && "text-muted-foreground")}>
            {row[column] === null ? "" : moment ? <span suppressHydrationWarning>{momentWords(new Date(row[column] as number).toISOString())}</span> : typeof row[column] === "number" && !key ? row[column].toLocaleString("en-GB", { maximumFractionDigits: 6, useGrouping: false }) : fileNames(row[column]) || String(row[column])}
          </TableCell>)}
        </TableRow>)}
      </TableBody>
    </table>
    <More busy={busy} error={error} left={last.count - rows.length} onMore={more} />
  </>;
}

/** Who changed what. The app writes it, and nobody can change it. */
function History({ id, search }: { id: string; search: string }) {
  const { last, items, busy, error, more } = useParts<{ past: Past[]; more: boolean }, Past>(items => `/api/databases/${id}/history?${new URLSearchParams({ search, ...items.length && { before: String(items.at(-1)!.id) } })}`, search, ({ past }) => past);
  if (!last) return <Waiting error={error} />;
  if (!items.length) return <Nothing search={search} />;
  return <>
    <ol className="mx-auto grid w-full max-w-3xl divide-y px-4 md:px-6">
      {items.map(({ id, at, name: who, through, changes }) => <li key={id} className="flex gap-3 py-4 text-sm">
        <PersonAvatar name={who ?? "–"} size="sm" className="mt-0.5" />
        <div className="grid min-w-0 flex-1 gap-2">
          <p className="flex items-baseline gap-x-2"><span className="shrink-0 font-medium">{who ?? "By itself"}</span><span className="min-w-0 flex-1 text-muted-foreground">{through}</span>
            <time dateTime={new Date(at).toISOString()} suppressHydrationWarning className="shrink-0 text-xs text-muted-foreground">{momentWords(new Date(at).toISOString())}</time></p>
          <Changes changes={changes} />
        </div>
      </li>)}
    </ol>
    <More busy={busy} error={error} left={last.more ? undefined : 0} onMore={more} />
  </>;
}

const Waiting = ({ error }: { error?: string }) => error ? <p role="alert" className="p-6 text-sm text-destructive">{error}</p>
  : <div role="status" aria-label="Loading" className="grid animate-in gap-4 p-6 delay-200 fade-in fill-mode-backwards">{[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-5" />)}</div>;
const Nothing = ({ search }: { search: string }) => <p className="px-4 py-12 text-center text-sm text-muted-foreground">{search ? `Nothing has "${search}" in it.` : "Nothing is here yet."}</p>;

/** `left` is how many there are still, when that is known. */
function More({ busy, error, left, onMore }: { busy: boolean; error?: string; left?: number; onMore: () => void }) {
  if (left === 0 && !error) return null;
  return <div className="sticky left-0 flex items-center justify-center gap-3 p-4">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button variant="outline" disabled={busy} onClick={onMore}>Show more</Button>
    {left !== undefined && <span className="text-sm text-muted-foreground tabular-nums">{left.toLocaleString("en-GB")} left</span>}
  </div>;
}

/** Everything else that a person does with a database as a whole. */
function Menu({ database }: { database: Database }) {
  const router = useRouter();
  const { id, title, owner, pages, copies, postgres } = database;
  const [open, setOpen] = useState<"name" | "program" | "delete">();
  const [copy, setCopy] = useState<Database["copies"][number]>();
  const [text, setText] = useState(title);
  const { busy, error, run } = useWork();
  const change = (body: object) => run(async () => { await send("PATCH", `/api/databases/${id}`, body); setOpen(undefined); setCopy(undefined); router.refresh(); });
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem render={<a href={`/api/databases/${id}/file?${new URLSearchParams({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })}`} download />}><DownloadIcon />Download as Excel</DropdownMenuItem>
        {owner.me && <>
          <DropdownMenuItem onClick={() => { setText(title); setOpen("name"); }}><PencilIcon />Rename</DropdownMenuItem>
          {copies.length > 0 && <DropdownMenuSub>
            <DropdownMenuSubTrigger><HistoryIcon />Go back to a copy</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-96 w-56 overflow-y-auto">{copies.map(copy => <DropdownMenuItem key={copy.copy} onClick={() => setCopy(copy)}>{momentWords(copy.at)}</DropdownMenuItem>)}</DropdownMenuSubContent>
          </DropdownMenuSub>}
          {postgres && <DropdownMenuItem onClick={() => setOpen("program")}><PlugIcon />Connect another program</DropdownMenuItem>}
          <DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onClick={() => setOpen("delete")}><Trash2Icon />Delete</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={open === "name"} onOpenChange={() => setOpen(undefined)}><DialogContent>
      <DialogHeader><DialogTitle>Rename</DialogTitle></DialogHeader>
      <form className="contents" onSubmit={event => { event.preventDefault(); void change({ name: text }); }}>
        <Input autoFocus aria-label="Name" value={text} onChange={({ target }) => setText(target.value)} onFocus={({ target }) => target.select()} />
        <FieldError>{error}</FieldError>
        <DialogFooter><Button type="submit" disabled={busy || !text.trim()}>Save</Button></DialogFooter>
      </form>
    </DialogContent></Dialog>
    <Dialog open={open === "program"} onOpenChange={() => setOpen(undefined)}><DialogContent><Program id={id} connected={postgres?.shown} /></DialogContent></Dialog>
    <AlertDialog open={copy !== undefined} onOpenChange={() => setCopy(undefined)}><AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>Go back to {copy && inSentence(momentWords(copy.at))}?</AlertDialogTitle>
        <AlertDialogDescription>What people entered after that is taken out again. The history stays, and there is a copy of how it is now.</AlertDialogDescription></AlertDialogHeader>
      <FieldError>{error}</FieldError>
      <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction disabled={busy} onClick={() => void change({ goBack: copy!.copy })}>Go back</AlertDialogAction></AlertDialogFooter>
    </AlertDialogContent></AlertDialog>
    <Deleting page={database} open={open === "delete"} onOpenChange={() => setOpen(undefined)} onDeleted={() => { router.replace(pages.length ? "/pages" : "/databases"); router.refresh(); }}
      more={pages.length > 0 && `${pages.length > 1 ? "These pages stop" : "This page stops"} working: ${pages.map(({ title }) => title).join(", ")}.`}>All that is in it, its history{postgres ? "" : " and its copies"} are gone after that</Deleting>
  </>;
}

/** What another program signs in with. It is there to read only once. */
function Program({ id, connected = false }: { id: string; connected?: boolean }) {
  const router = useRouter();
  const [login, setLogin] = useState<Login>();
  const { busy, error, run } = useWork();
  const change = (method: "POST" | "DELETE") => run(async () => { setLogin(await send<Login | null>(method, `/api/databases/${id}/login`) ?? undefined); router.refresh(); });
  return <>
    <DialogHeader><DialogTitle>Connect another program</DialogTitle>
      <DialogDescription>{login ? "Copy this now. It is not shown again." : `Such as Power BI. It can read all of this database and change nothing.${connected ? " One has a login now. A new one takes its place." : ""}`}</DialogDescription></DialogHeader>
    {login && <dl className="grid gap-3">{([["Server", login.server], ["Database", login.database], ["User", login.user], ["Password", login.password], ["Or all in one", login.address]] as const).map(([name, value]) =>
      <div key={name} className="grid gap-1"><dt className="text-sm text-muted-foreground">{name}</dt><dd><Copied name={name} value={value} /></dd></div>)}</dl>}
    <FieldError>{error}</FieldError>
    <DialogFooter>
      {connected && <Button variant="outline" disabled={busy} onClick={() => void change("DELETE")}>Disconnect</Button>}
      {!login && <Button disabled={busy} onClick={() => void change("POST")}>{connected ? "Make a new login" : "Make a login"}</Button>}
    </DialogFooter>
  </>;
}

function Copied({ name, value }: { name: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return <InputGroup>
    <InputGroupInput readOnly aria-label={name} value={value} onFocus={({ target }) => target.select()} className="font-mono text-xs" />
    <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label={`Copy: ${name}`} onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => {})}>{copied ? <CheckIcon /> : <CopyIcon />}</InputGroupButton></InputGroupAddon>
  </InputGroup>;
}
