import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { findDocument } from "@/lib/documents";
import { memberPage } from "@/lib/session";
import { WholeDocument } from "./whole-document";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ version?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: findDocument(await memberPage(), (await params).id)?.title ?? "Document" };
}

/** One document at its own address. */
export default async function DocumentPage({ params, searchParams }: Props) {
  const document = findDocument(await memberPage(), (await params).id), version = Number((await searchParams).version) || undefined;
  if (!document) notFound();
  return <WholeDocument document={document} version={version === document.version ? undefined : version} />;
}
