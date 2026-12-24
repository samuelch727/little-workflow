import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { memberPage } from "@/lib/session";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { name, role, team } = await memberPage();
  const open = (await cookies()).get("sidebar_state")?.value !== "false";
  return <AppShell me={{ name, role, team }} open={open}>{children}</AppShell>;
}
