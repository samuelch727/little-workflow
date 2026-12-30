"use client";

import { MessageCircleIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef } from "react";
import { PageHeader } from "@/components/app-shell";
import { DialogArea } from "@/components/dialog-area";
import { DocumentIcon, DocumentMenu, Others, Saved } from "@/components/document-actions";
import { DocumentView } from "@/components/office/document-view";
import { useLive } from "@/components/office/live";
import { EarlierVersion, Share } from "@/components/page-actions";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import type { Document } from "@/lib/documents";
import { kindOfRoom } from "@/lib/live/kinds";
import { askAbout } from "../../document-panel";

export function WholeDocument({ document, version }: { document: Document; version?: number }) {
  const router = useRouter();
  const area = useRef<HTMLDivElement>(null);
  const { document: open, status } = useLive(document.id, kindOfRoom(document.name), version);
  const { url, title, owner, versions } = document;
  const onVersion = (version: number) => { router.replace(versions[0] && version < versions[0].version ? `${url}?version=${version}` : url); router.refresh(); };
  return <DialogArea value={area}><div ref={area} className="dialog-area relative flex min-h-0 flex-1 flex-col bg-background">
    <PageHeader title={<span className="flex items-center gap-2"><DocumentIcon kind={document.kind} className="size-4.5" /><span className="truncate">{title}</span></span>} note={owner.me ? undefined : `By ${owner.name}`} actions={<>
      <Saved status={status} />
      <Others status={status} />
      <DocumentMenu document={document} onVersion={onVersion} onChanged={() => router.refresh()} onDeleted={() => { router.replace("/documents"); router.refresh(); }} />
      <Share page={document} onChanged={() => router.refresh()} />
      <Button aria-label={`Ask ${name}`} nativeButton={false} render={<Link href={`/?beside=document:${document.id}`} onClick={event => { if (event.metaKey || event.ctrlKey) return; event.preventDefault(); router.push(askAbout(document.id)); }} />}><MessageCircleIcon /><span className="max-md:hidden">Ask {name}</span></Button>
    </>} />
    <EarlierVersion page={document} version={version} onVersion={onVersion} />
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto"><DocumentView document={document} open={open} status={status} version={version} /></div>
  </div></DialogArea>;
}
