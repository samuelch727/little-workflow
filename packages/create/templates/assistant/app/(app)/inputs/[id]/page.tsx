import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { inputFor } from "@/lib/data-inputs";
import { memberPage } from "@/lib/session";
import { WholeInput } from "./whole-input";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: inputFor(await memberPage(), (await params).id)?.name ?? "Input" };
}

/** An input at its own address. The phone opens it with the code on the card, and is set up there. */
export default async function InputPage({ params }: Props) {
  const input = inputFor(await memberPage(), (await params).id);
  if (!input) notFound();
  return <WholeInput now={input} />;
}
