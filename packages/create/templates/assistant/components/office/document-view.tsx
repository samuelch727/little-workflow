"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import type { DocumentKind } from "@/lib/document-kinds";
import type { Document } from "@/lib/documents";
import type { Editable, LiveStatus } from "@/lib/live/session";
import { PictureView } from "./picture-view";

export type EditorProps = { document: Editable<never>; status: LiveStatus; mayChange: boolean };

const Loading = () => <div role="status" aria-label="Loading" className="mx-auto grid w-full max-w-3xl gap-5 px-6 py-12"><Skeleton className="h-9 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-56" /></div>;
const load = (editor: () => Promise<ComponentType<EditorProps>>) => dynamic<EditorProps>(async () => ({ default: await editor() }), { ssr: false, loading: Loading });

/** Each editor is loaded when somebody opens a document of its kind. */
const editors: Partial<Record<DocumentKind, ComponentType<EditorProps>>> = {
  markdown: load(async () => (await import("./markdown-editor")).MarkdownEditor as ComponentType<EditorProps>),
  word: load(async () => (await import("./word-editor")).WordEditor as ComponentType<EditorProps>),
  sheet: load(async () => (await import("./sheet-editor")).SheetEditor as ComponentType<EditorProps>),
  pdf: load(async () => (await import("./pdf-editor")).PdfEditor as ComponentType<EditorProps>),
  slides: load(async () => (await import("./slides-editor")).SlidesEditor as ComponentType<EditorProps>),
};

export function DocumentView({ document, open, status, version }: { document: Document; open?: Editable; status: LiveStatus; version?: number }) {
  const Editor = editors[document.kind];
  if (document.kind === "picture") return <PictureView document={document} version={version} />;
  if (status.state === "gone") return <p className="p-6 text-muted-foreground">{status.problem ?? "This document is not here any more, or it is not shared with you."}</p>;
  if (!Editor) return null;
  if (!open) return status.problem ? <p role="alert" className="p-6 text-muted-foreground">{status.problem}</p> : <Loading />;
  return <Editor document={open as Editable<never>} status={status} mayChange={version === undefined && status.mayChange} />;
}
