import type { Metadata } from "next";
import { memberPage } from "@/lib/session";
import { workflowTitle } from "@/lib/workflows";
import { Workflow } from "./workflow";

type Props = { params: Promise<{ name: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: workflowTitle(decodeURIComponent((await params).name)) };
}

/** One workflow: what is inside, and what its runs did. */
export default async function WorkflowPage({ params }: Props) {
  await memberPage();
  return <Workflow name={decodeURIComponent((await params).name)} />;
}
