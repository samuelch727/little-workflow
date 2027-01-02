"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { DialogArea } from "@/components/dialog-area";
import { DocumentIcon, DocumentMenu, Others, Saved } from "@/components/document-actions";
import { DocumentView } from "@/components/office/document-view";
import { useLive } from "@/components/office/live";
import { EarlierVersion, Share } from "@/components/page-actions";
import { kinds } from "@/lib/document-kinds";
import type { Document } from "@/lib/documents";
import { kindOfRoom } from "@/lib/live/kinds";
import { documentAppPath } from "@/lib/places";

/** The app around it has the title and the way back. */
export function DocumentAlone({ document, version }: { document: Document; version?: number }) {
  const router = useRouter();
  const area = useRef<HTMLDivElement>(null);
  const { id, kind, name, owner, versions } = document;
  const { document: open, status } = useLive(id, kindOfRoom(name), version);
  // The keyboard of a phone makes the page lower. The line that the person writes in stays in sight.
  useEffect(() => {
    const onResize = () => {
      const node = getSelection()?.focusNode, line = node instanceof Element ? node : node?.parentElement;
      if (line && area.current?.contains(line) && window.document.activeElement?.contains(line)) line.scrollIntoView({ block: "nearest" });
    };
    // Not the window's own event: that one comes before the page has its new height.
    const observer = new ResizeObserver(onResize);
    observer.observe(area.current!);
    return () => observer.disconnect();
  }, []);
  const path = documentAppPath(id);
  const onVersion = (version: number) => { router.replace(versions[0] && version < versions[0].version ? `${path}?version=${version}` : path); router.refresh(); };
  return <DialogArea value={area}><div ref={area} className="dialog-area relative flex h-dvh flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
    <header className="flex h-12 shrink-0 items-center gap-2 border-b pr-1 pl-4 text-sm text-muted-foreground">
      <DocumentIcon kind={kind} className="size-4" /><span className="mr-auto truncate">{kinds[kind].label}{!owner.me && `, by ${owner.name}`}</span>
      <Saved status={status} />
      <Others status={status} />
      <Share small page={document} onChanged={() => router.refresh()} />
      <DocumentMenu document={document} onVersion={onVersion} onChanged={() => router.refresh()} onCopied={copy => router.push(documentAppPath(copy.id))} onDeleted={() => window.location.assign("/documents")} />
    </header>
    <EarlierVersion page={document} version={version} onVersion={onVersion} />
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto"><DocumentView document={document} open={open} status={status} version={version} /></div>
  </div></DialogArea>;
}
