import type { Metadata } from "next";
import { looseDatabases } from "@/lib/databases";
import { memberPage } from "@/lib/session";
import { Databases } from "./databases";

export const metadata: Metadata = { title: "Databases" };

/** What is shared, and what no page uses any more. What one page keeps is in the menu of that page. */
export default async function DatabasesPage() {
  return <Databases databases={looseDatabases(await memberPage())} />;
}
