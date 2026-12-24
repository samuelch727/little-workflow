"use client";

import { ChevronsUpDownIcon, LogOutIcon, SettingsIcon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { AssistantMark, type Presence } from "@/components/assistant-mark";
import { Brand } from "@/components/brand";
import { PersonAvatar } from "@/components/person";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider,
  SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import { assistant } from "@/lib/brand";
import type { Person } from "@/lib/people";
import { signOut } from "@/lib/send";

type Me = Pick<Person, "name" | "role" | "team">;

/** The navigation around every page. The conversation with the assistant is the home page, and everything else is a side room. */
export function AppShell({ me, open, children }: { me: Me; open: boolean; children: ReactNode }) {
  // The pages only read the session. This one call from the browser renews it, so a person who comes back often stays signed in.
  useEffect(() => { void fetch("/api/auth/get-session").catch(() => {}); }, []);
  return <SidebarProvider defaultOpen={open} className="h-dvh min-h-0">
    <AppSidebar me={me} />
    <SidebarInset className="min-h-0 min-w-0">{children}</SidebarInset>
  </SidebarProvider>;
}

function AppSidebar({ me }: { me: Me }) {
  const path = usePathname();
  const { setOpenMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  const pages = [
    ...me.role === "admin" ? [{ href: "/people", label: "People", icon: UsersIcon }] : [],
  ];
  return <Sidebar>
    <SidebarHeader className="h-14 justify-center px-4"><Brand /></SidebarHeader>
    <SidebarContent>
      <SidebarGroup>
        <SidebarMenu className="gap-1">
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" isActive={path === "/"} render={<Link href="/" onClick={close} />} className="h-14 gap-3">
              <AssistantMark className="size-9!" />
              <span className="font-medium">{assistant}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {pages.map(({ href, label, icon: Icon }) => <SidebarMenuItem key={href}>
            <SidebarMenuButton isActive={path === href || path.startsWith(`${href}/`)} render={<Link href={href} onClick={close} />} className="max-md:h-10"><Icon /><span>{label}</span></SidebarMenuButton>
          </SidebarMenuItem>)}
        </SidebarMenu>
      </SidebarGroup>
    </SidebarContent>
    <SidebarFooter>
      <SidebarMenu><SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger render={<SidebarMenuButton size="lg" />}>
            <PersonAvatar name={me.name} />
            <span className="grid flex-1 leading-tight"><span className="truncate font-medium">{me.name}</span><span className="truncate text-xs text-muted-foreground">{me.team}</span></span>
            <ChevronsUpDownIcon className="text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-(--anchor-width)">
            <DropdownMenuItem render={<Link href="/settings" onClick={close} />}><SettingsIcon />Settings</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void signOut().catch(() => {})}><LogOutIcon />Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem></SidebarMenu>
    </SidebarFooter>
  </Sidebar>;
}

/** The bar on top of every page. */
export function PageHeader({ title, mark, actions }: { title: ReactNode; mark?: Presence; actions?: ReactNode }) {
  return <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:px-4">
    <SidebarTrigger className="-ml-1" />
    {mark && <AssistantMark presence={mark} className="size-7" />}
    <h1 className="min-w-0 truncate font-medium">{title}</h1>
    <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
  </header>;
}
