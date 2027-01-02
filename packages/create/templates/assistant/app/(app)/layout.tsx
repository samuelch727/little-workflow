import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { AssistantProvider } from "@/components/assistant";
import { GroupsProvider } from "@/components/groups";
import { SetupGuide } from "@/components/guide";
import { company } from "@/lib/brand";
import { mine } from "@/lib/chats";
import { hasLoose } from "@/lib/databases";
import { groupsOf } from "@/lib/groups";
import { guided } from "@/lib/guide";
import { place } from "@/lib/littledb";
import { memberPage } from "@/lib/session";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const person = await memberPage();
  const { id, name, role, team } = person;
  const open = (await cookies()).get("sidebar_state")?.value !== "false";
  return <AssistantProvider place={place()} mine={mine(person)} me={{ id, name, role, team }}>
    <GroupsProvider groups={groupsOf(person)} me={id}><AppShell company={company} open={open} databases={hasLoose(person)}>{children}</AppShell></GroupsProvider>
    {role === "admin" && guided() && <SetupGuide />}
  </AssistantProvider>;
}
