import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { AssistantProvider } from "@/components/assistant";
import { mine } from "@/lib/chats";
import { place } from "@/lib/littledb";
import { memberPage } from "@/lib/session";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const person = await memberPage();
  const { name, role, team } = person;
  const open = (await cookies()).get("sidebar_state")?.value !== "false";
  return <AssistantProvider place={place()} mine={mine(person)} me={{ name, role, team }}>
    <AppShell open={open}>{children}</AppShell>
  </AssistantProvider>;
}
