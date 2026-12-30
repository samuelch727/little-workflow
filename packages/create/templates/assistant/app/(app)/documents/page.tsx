import type { Metadata } from "next";
import { listDocuments } from "@/lib/documents";
import { memberPage } from "@/lib/session";
import { Documents } from "./documents";

export const metadata: Metadata = { title: "Documents" };

/** The person's documents, and the ones that others share with them. */
export default async function DocumentsPage({ searchParams }: { searchParams: Promise<{ search?: string }> }) {
  const { search = "" } = await searchParams;
  return <Documents search={search} documents={listDocuments(await memberPage(), search)} />;
}
