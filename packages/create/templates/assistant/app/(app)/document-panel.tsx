"use client";

import { ChevronRightIcon, ExternalLinkIcon, FileIcon } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { DocumentIcon, DocumentMenu, Others, Saved } from "@/components/document-actions";
import { DocumentView } from "@/components/office/document-view";
import { useLive } from "@/components/office/live";
import { EarlierVersion, Share } from "@/components/page-actions";
import { closeBeside, showBeside, SidePanel, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { kinds } from "@/lib/document-kinds";
import type { Document } from "@/lib/documents";
import type { Entry } from "@/lib/entries";
import { kindOfRoom } from "@/lib/live/kinds";
import { cn } from "@/lib/utils";

/** A document for a page that has only its id. Null when the person can't open it. */
export function useDocument(id?: string) {
  const [document, setDocument] = useState<Document | null>();
  const load = useCallback(async () => {
    if (!id) return setDocument(undefined);
    const response = await fetch(`/api/documents/${id}`).catch(() => undefined);
    setDocument(response?.ok ? await response.json() as Document : null);
  }, [id]);
  useEffect(() => void load(), [load]);
  return { document: document?.id === id ? document : document === null ? null : undefined, load };
}

/**
 * The document that the next message is about: the one beside the conversation. On a small screen it covers the
 * conversation, so there it stays the one after it is closed. The person can say no to it.
 */
export function useAbout() {
  const beside = useBeside(), open = beside?.kind === "document" ? beside.id.split("@")[0] : undefined;
  const params = useSearchParams(), asked = params.get("about") ?? undefined;
  const [about, setAbout] = useState(open ?? asked);
  useEffect(() => { if (open || matchMedia("(min-width: 64rem)").matches && !asked) setAbout(open); }, [open]);
  return { about, leave: () => setAbout(undefined), sent: () => { if (!open) setAbout(undefined); } };
}

/** Goes from a document to the assistant. On a small screen the two have no place side by side, so the conversation comes first. */
export const askAbout = (id: string) => matchMedia("(min-width: 64rem)").matches ? `/?beside=document:${id}` : `/?about=${id}`;

/** A document beside the conversation, where the person and the assistant both work on it. `address` is its id, and `id@3` an earlier version. */
export function DocumentPanel({ address }: { address: string }) {
  const [id = "", wanted] = address.split("@");
  const { document, load } = useDocument(id);
  if (document) return <Opened document={document} version={wanted ? Number(wanted) : undefined} onChanged={() => void load()} />;
  return <SidePanel title={document === null ? "Document" : ""}>
    {document === null ? <p className="p-6 text-muted-foreground">This document is not here any more, or it is not shared with you.</p>
      : <div role="status" aria-label="Loading" className="grid gap-5 p-6"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-56" /></div>}
  </SidePanel>;
}

function Opened({ document, version, onChanged }: { document: Document; version?: number; onChanged: () => void }) {
  const { id, kind, name, title, url, owner, versions } = document;
  const { document: open, status } = useLive(id, kindOfRoom(name), version);
  const onVersion = (version: number) => { showBeside("document", versions[0] && version < versions[0].version ? `${id}@${version}` : id, { quietly: true }); onChanged(); };
  return <SidePanel fills title={title} note={<><DocumentIcon kind={kind} className="size-3.5" />{kinds[kind].label}{!owner.me && `, by ${owner.name}`}</>} actions={<>
    <Saved status={status} />
    <Others status={status} />
    <Share small page={document} onChanged={onChanged} />
    <Button variant="ghost" size="icon" aria-label="Open on its own" nativeButton={false} className="max-md:size-10" render={<Link href={url} />}><ExternalLinkIcon /></Button>
    <DocumentMenu document={document} onVersion={onVersion} onChanged={onChanged} onDeleted={closeBeside} />
  </>}>
    <div className="flex h-full flex-col">
      <EarlierVersion page={document} version={version} onVersion={onVersion} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto"><DocumentView document={document} open={open} status={status} version={version} /></div>
    </div>
  </SidePanel>;
}

const did = { made: "", changed: ", changed", kept: "" };

/** Stands in the conversation for a document that the assistant made or changed. It opens beside, also while it is still being written. */
export function DocumentCard({ entry: { call, document, name, is, did: what, writing } }: { entry: Extract<Entry, { kind: "document" }> }) {
  const { drafts } = useAssistant().state;
  const { stone } = useWho();
  const beside = useBeside(), id = document ?? drafts[call], open = beside?.kind === "document" && id !== undefined && beside.id.startsWith(id);
  return <Item className={cn("max-w-md rounded-xl bg-card text-left transition-shadow duration-200", id && "cursor-pointer hover:bg-muted/50", open ? "shadow-[0_0_0_1.5px_color-mix(in_srgb,var(--assistant)_55%,transparent)]" : "shadow-raised")}
    render={<button type="button" disabled={!id} aria-pressed={open} onClick={() => showBeside("document", id!)} />}>
    <ItemMedia className="size-10 rounded-lg bg-muted">{is ? <DocumentIcon kind={is} /> : <FileIcon className="size-5 text-muted-foreground" />}</ItemMedia>
    <ItemContent><ItemTitle>{name}</ItemTitle><ItemDescription>{writing ? <span className="flex items-center gap-1.5"><AssistantMark stone={stone} presence="working" className="size-3.5" /><span className="shimmer">Writing</span></span> : `${is ? kinds[is].label : "Document"}${did[what]}`}</ItemDescription></ItemContent>
    <ItemActions>{id && <ChevronRightIcon className="size-4 text-muted-foreground" />}</ItemActions>
  </Item>;
}
