import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { findDatabase, tablesOf } from "@/lib/databases";
import { memberPage } from "@/lib/session";
import { WholeDatabase } from "./whole-database";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: findDatabase(await memberPage(), (await params).id)?.title ?? "Database" };
}

/** One database at its own address: its tables, and who changed what. */
export default async function DatabasePage({ params }: Props) {
  const viewer = await memberPage(), database = findDatabase(viewer, (await params).id);
  if (!database) notFound();
  return <WholeDatabase database={database} tables={await tablesOf(viewer, database.id)} />;
}
