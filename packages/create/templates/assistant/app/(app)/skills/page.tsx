import type { Metadata } from "next";
import { memberPage } from "@/lib/session";
import { skillsPage } from "@/lib/skills";
import { SkillsPage } from "./skills";

export const metadata: Metadata = { title: "Skills" };

type Props = { searchParams: Promise<{ team?: string | string[]; failed?: string | string[] }> };

/** How this person, their team and the company want things done, and the apps that the assistant can use for them. It comes from this server only, so the browser gets no more than the person may see. */
export default async function Page({ searchParams }: Props) {
  const person = await memberPage();
  const { team, failed } = await searchParams;
  return <SkillsPage skills={await skillsPage(person, typeof team === "string" ? team : undefined)} failed={typeof failed === "string" ? failed : undefined} />;
}
