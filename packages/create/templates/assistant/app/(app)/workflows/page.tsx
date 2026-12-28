import type { Metadata } from "next";
import { memberPage } from "@/lib/session";
import { Workflows } from "./workflows";

export const metadata: Metadata = { title: "Workflows" };

/** The workflows this person can run. The browser asks LittleDB itself, as this person. */
export default async function WorkflowsPage() {
  await memberPage();
  return <Workflows />;
}
