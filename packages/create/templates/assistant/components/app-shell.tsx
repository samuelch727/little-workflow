"use client";

import { BookmarkIcon, ChevronsUpDownIcon, EyeIcon, LayoutGridIcon, LogOutIcon, PlusIcon, SettingsIcon, UsersIcon, WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useAssistant } from "@/components/assistant";
import { AssistantMark, type Presence } from "@/components/assistant-mark";
import { Brand } from "@/components/brand";
import { PersonAvatar } from "@/components/person";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu,
  SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import { isNew } from "@/lib/assistant";
import { assistant } from "@/lib/brand";
import { sinceWords } from "@/lib/dates";
import { signOut } from "@/lib/send";
import { chatTitle, newTopic } from "@/lib/topics";

/** The navigation around every page. The conversation with the assistant is the home page, and everything else is a side room. */
export function AppShell({ open, children }: { open: boolean; children: ReactNode }) {
  // The pages only read the session. This one call from the browser renews it, so a person who comes back often stays signed in.
  useEffect(() => { void fetch("/api/auth/get-session").catch(() => {}); }, []);
  return <SidebarProvider defaultOpen={open} className="h-dvh min-h-0">
    <AppSidebar />
    <SidebarInset className="min-h-0 min-w-0">{children}</SidebarInset>
  </SidebarProvider>;
}

/** Something the assistant wrote that the person has not read yet. */
function Dot({ label }: { label: string }) {
  return <span className="block size-2 rounded-full bg-signal"><span className="sr-only">{label}</span></span>;
}

/** The conversations with something new. The one on the screen is never among them. */
function useNews() {
  const { state } = useAssistant();
  const path = usePathname();
  const here = path === "/" ? state.main.at(-1) : path.replace("/t/", "");
  return new Set(state.chats.filter(chat => chat.id !== here && isNew(state, chat)).map(({ id }) => id));
}

function AppSidebar() {
  const { me, state } = useAssistant();
  const { chats, main, watches, working } = state;
  const path = usePathname();
  const router = useRouter();
  const news = useNews();
  const { setOpenMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  const armed = watches.filter(({ status }) => status === "armed").length;
  const pages = [
    { href: "/watching", label: "Watching", icon: EyeIcon, count: armed },
    { href: "/workflows", label: "Workflows", icon: WorkflowIcon },
    { href: "/memory", label: "Memory", icon: BookmarkIcon },
    { href: "/pages", label: "Pages", icon: LayoutGridIcon },
    ...me.role === "admin" ? [{ href: "/people", label: "People", icon: UsersIcon }] : [],
  ];
  const current = chats.find(({ id }) => id === main.at(-1));
  const presence: Presence = news.has(main.at(-1)!) ? "new" : working.length ? "working" : armed ? "watching" : "idle";
  const topics = chats.filter(chat => chat !== current).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(({ id }) => id);
  // A topic with no message yet is not in the list. While it is on the screen, it stands on top.
  const here = path.startsWith("/t/") ? path.slice(3) : undefined;
  if (here && state.opened[here] && !chats.some(({ id }) => id === here)) topics.unshift(here);
  return <Sidebar>
    <SidebarHeader className="h-14 justify-center px-4"><Brand /></SidebarHeader>
    <SidebarContent>
      <SidebarGroup>
        <SidebarMenu className="gap-1">
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" isActive={path === "/"} render={<Link href="/" onClick={close} />} className="h-14 gap-3">
              <AssistantMark presence={presence} className="size-9!" />
              <span className="flex flex-1 items-baseline justify-between gap-2">
                <span className="font-medium">{assistant}</span>
                {current && <time dateTime={current.updatedAt} className="text-xs text-muted-foreground">{sinceWords(current.updatedAt)}</time>}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {pages.map(({ href, label, icon: Icon, count }) => <SidebarMenuItem key={href}>
            <SidebarMenuButton isActive={path === href || path.startsWith(`${href}/`)} render={<Link href={href} onClick={close} />} className="max-md:h-10"><Icon /><span>{label}</span></SidebarMenuButton>
            {!!count && <SidebarMenuBadge className="max-md:top-2.5!">{count}</SidebarMenuBadge>}
          </SidebarMenuItem>)}
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>Topics</SidebarGroupLabel>
        <SidebarGroupAction aria-label="New topic" onClick={() => { close(); router.push(newTopic()); }}><PlusIcon /></SidebarGroupAction>
        <SidebarGroupContent>
          <SidebarMenu>
            {topics.map(id => <SidebarMenuItem key={id}>
              <SidebarMenuButton isActive={id === here} render={<Link href={`/t/${id}`} onClick={close} />} className="max-md:h-10"><span>{chatTitle(state, id) ?? "New topic"}</span></SidebarMenuButton>
              {news.has(id) && <SidebarMenuBadge className="max-md:top-2.5!"><Dot label="New message" /></SidebarMenuBadge>}
            </SidebarMenuItem>)}
          </SidebarMenu>
        </SidebarGroupContent>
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

/** The bar on top of every page. On a phone the menu button carries the mark for something new in another conversation. */
export function PageHeader({ title, mark, actions }: { title: ReactNode; mark?: Presence; actions?: ReactNode }) {
  const news = useNews();
  return <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:px-4">
    <span className="relative -ml-1">
      <SidebarTrigger />
      {news.size > 0 && <span className="pointer-events-none absolute top-0.5 right-0.5 md:hidden"><Dot label="New message in another conversation" /></span>}
    </span>
    {mark && <AssistantMark presence={mark} className="size-7" />}
    <h1 className="min-w-0 truncate font-medium">{title}</h1>
    <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
  </header>;
}
