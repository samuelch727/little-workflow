import { notFound } from "next/navigation";
import { findPage } from "@/lib/pages";
import { memberPage } from "@/lib/session";
import { WholePage } from "./whole-page";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ version?: string }> };

/** One page at its own address. It reads its data again each time somebody opens it, as that person. */
export default async function PagePage({ params, searchParams }: Props) {
  const page = findPage(await memberPage(), (await params).id, Number((await searchParams).version) || undefined);
  if (!page) notFound();
  return <WholePage page={page} />;
}
