import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { AssistantProvider } from "@/components/assistant";
import { GroupsProvider } from "@/components/groups";
import { mine } from "@/lib/chats";
import { findDocument } from "@/lib/documents";
import { groupsOf } from "@/lib/groups";
import { place } from "@/lib/littledb";
import { memberPage } from "@/lib/session";
import { DocumentAlone } from "./document-alone";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ version?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: { absolute: findDocument(await memberPage(), (await params).id)?.title ?? "Document" } };
}

/** A phone would zoom in on the text that is being written. */
export const viewport: Viewport = { viewportFit: "cover", maximumScale: 1 };

/** One document with nothing of the app around it. An app outside the browser shows it in a web view. */
export default async function DocumentAppPage({ params, searchParams }: Props) {
  const person = await memberPage(), { id, name, role, team } = person;
  const document = findDocument(person, (await params).id), version = Number((await searchParams).version) || undefined;
  if (!document) notFound();
  return <AssistantProvider place={place()} mine={mine(person)} me={{ id, name, role, team }}>
    {/* The changes of others come with the group chats, through one request. */}
    <GroupsProvider groups={groupsOf(person)} me={id}><DocumentAlone document={document} version={version === document.version ? undefined : version} /></GroupsProvider>
  </AssistantProvider>;
}
