import type { Metadata } from "next";
import { memoryPage } from "@/lib/memory";
import { memberPage } from "@/lib/session";
import { Memory } from "./memory";

export const metadata: Metadata = { title: "Memory" };

type Props = { searchParams: Promise<{ team?: string | string[] }> };

/** What the assistant remembers. It comes from this server only, so the browser gets no more than the person may see. */
export default async function MemoryPage({ searchParams }: Props) {
  const person = await memberPage();
  const { team } = await searchParams;
  return <Memory memory={await memoryPage(person, typeof team === "string" ? team : undefined)} />;
}
