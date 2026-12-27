import type { Metadata } from "next";
import { listPages } from "@/lib/pages";
import { memberPage } from "@/lib/session";
import { Library } from "./library";

export const metadata: Metadata = { title: "Pages" };

/** The person's pages, and the ones that others share with them. */
export default async function PagesPage() {
  return <Library pages={listPages(await memberPage())} />;
}
