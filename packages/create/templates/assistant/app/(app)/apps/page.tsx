import type { Metadata } from "next";
import { appsPage, builtApps, onlyBuilt } from "@/lib/apps";
import { memberPage } from "@/lib/session";
import { AppsPage } from "./apps";

export const metadata: Metadata = { title: "Apps" };

type Props = { searchParams: Promise<{ team?: string | string[]; failed?: string | string[] }> };

/** The apps that the assistant can use for this person, their team and the company. It comes from this server only, so the browser gets no more than the person may see. */
export default async function Page({ searchParams }: Props) {
  const person = await memberPage();
  const { team, failed } = await searchParams;
  const wanted = typeof team === "string" ? team : undefined, connected = await appsPage(person, wanted), apps = connected ?? onlyBuilt(person, wanted);
  return <AppsPage apps={apps} built={builtApps(person, apps)} on={connected !== null} failed={typeof failed === "string" ? failed : undefined} />;
}
