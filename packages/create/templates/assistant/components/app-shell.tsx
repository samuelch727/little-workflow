"use client";

import { BookmarkIcon, BookOpenIcon, ChevronsUpDownIcon, DatabaseIcon, EyeIcon, FileTextIcon, LayoutGridIcon, LockIcon, LogOutIcon, MessagesSquareIcon, PlugIcon, PlusIcon, SettingsIcon, SignpostIcon, UsersIcon, WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantForm } from "@/components/assistant-form";
import { AssistantMark, type Presence } from "@/components/assistant-mark";
import { Brand } from "@/components/brand";
import { GroupForm } from "@/components/group-form";
import { useGroups } from "@/components/groups";
import { PersonAvatar } from "@/components/person";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu,
  SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import { chatsWith, isNew, presenceOf, whoIs, whoseChat } from "@/lib/assistant";
import { useArrival } from "@/lib/device";
import { assistantPage, chatPage, groupPage, own } from "@/lib/places";
import { putAway, tellGuide, useGuide } from "@/lib/guide-state";
import { signOut } from "@/lib/send";

/** The navigation around every page. The conversations with the assistants are the home, and everything else is a side room. `databases` says that there is something under Databases for this person. */
export function AppShell({ company, open, databases, children }: { company: string; open: boolean; databases: boolean; children: ReactNode }) {
  useArrival();
  return <SidebarProvider defaultOpen={open} className="h-dvh min-h-0">
    <AppSidebar company={company} databases={databases} />
    <SidebarInset className="min-h-0 min-w-0">{children}</SidebarInset>
  </SidebarProvider>;
}

/** Something new that the person has not read yet. */
function Dot({ label }: { label: string }) {
  return <span className="block size-2 rounded-full bg-signal"><span className="sr-only">{label}</span></span>;
}

/** The person's assistants, their own first. `news` is the page that shows what is new, when it is not on the screen already. */
function useAssistants() {
  const { state } = useAssistant();
  const [, kind, id = ""] = usePathname().split("/");
  const here = !kind ? own : kind === "a" ? id : kind === "c" ? whoseChat(id) : undefined;
  return [own, ...state.assistants.map(({ id }) => id)].map(each => {
    const who = whoIs(state, each)!;
    const current = here === each;
    const onScreen = current && (kind === "c" ? id : state.open[each]?.chat);
    const chat = chatsWith(state, each).find(chat => chat.id !== onScreen && isNew(state, chat));
    return { ...who, current, news: chat ? chatPage(chat.id) : who.shared?.fresh && !current ? assistantPage(each) : undefined };
  });
}

function AppSidebar({ company, databases }: { company: string; databases: boolean }) {
  const { me, state } = useAssistant();
  const path = usePathname();
  const assistants = useAssistants();
  const { store, state: { groups } } = useGroups();
  const [making, setMaking] = useState<"assistant" | "group">();
  const { guide, away } = useGuide();
  const { setOpenMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  const pages = [
    { href: "/watching", label: "Watching", icon: EyeIcon, count: state.watches.filter(({ status }) => status === "armed").length + state.wakes.filter(({ on }) => on).length + state.planned.filter(({ paused }) => !paused).length },
    { href: "/workflows", label: "Workflows", icon: WorkflowIcon },
    { href: "/skills", label: "Skills", icon: BookOpenIcon },
    { href: "/apps", label: "Apps", icon: PlugIcon },
    { href: "/memory", label: "Memory", icon: BookmarkIcon },
    { href: "/documents", label: "Documents", icon: FileTextIcon },
    { href: "/pages", label: "Pages", icon: LayoutGridIcon },
    ...databases ? [{ href: "/databases", label: "Databases", icon: DatabaseIcon }] : [],
    ...me.role === "admin" ? [{ href: "/people", label: "People", icon: UsersIcon }] : [],
  ];
  return <><Sidebar>
    <SidebarHeader className="h-14 justify-center px-4"><Brand company={company} /></SidebarHeader>
    <SidebarContent>
      <SidebarGroup>
        <SidebarGroupLabel>Assistants</SidebarGroupLabel>
        <SidebarGroupAction aria-label="New assistant" onClick={() => { close(); setMaking("assistant"); }}><PlusIcon /></SidebarGroupAction>
        <SidebarGroupContent>
          <SidebarMenu className="gap-1">
            {assistants.map(({ id, name, stone, shared, current, news }) => <SidebarMenuItem key={id}>
              <SidebarMenuButton size="lg" isActive={current} render={<Link href={news ?? assistantPage(id)} onClick={close} />} className="gap-2.5">
                <AssistantMark stone={stone} presence={presenceOf(state, id)} className="size-8!" />
                <span className="flex-1 font-medium">{name}</span>
                {news ? <Dot label="Something new" /> : <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground *:[svg]:size-3!">
                  {shared ? <><UsersIcon aria-label="People who share it:" />{shared.people.length}</> : <><LockIcon />Only you</>}
                </span>}
              </SidebarMenuButton>
            </SidebarMenuItem>)}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarGroupLabel>Group chats</SidebarGroupLabel>
        <SidebarGroupAction aria-label="New group chat" onClick={() => { close(); setMaking("group"); }}><PlusIcon /></SidebarGroupAction>
        <SidebarGroupContent>
          {groups.length === 0 ? <p className="px-2 pb-1 text-xs text-muted-foreground">None yet</p> : <SidebarMenu className="gap-1">
            {groups.map(group => <SidebarMenuItem key={group.id}>
              <SidebarMenuButton isActive={path === groupPage(group.id)} render={<Link href={groupPage(group.id)} onClick={close} />} className="max-md:h-10">
                <MessagesSquareIcon /><span className="flex-1 truncate">{group.name}</span>{store.isNew(group) && <Dot label="Something new" />}
              </SidebarMenuButton>
            </SidebarMenuItem>)}
          </SidebarMenu>}
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup>
        <SidebarMenu className="gap-1">
          {pages.map(({ href, label, icon: Icon, count }) => <SidebarMenuItem key={href}>
            <SidebarMenuButton isActive={path === href || path.startsWith(`${href}/`)} render={<Link href={href} onClick={close} />} className="max-md:h-10"><Icon /><span>{label}</span></SidebarMenuButton>
            {!!count && <SidebarMenuBadge className="max-md:top-2.5!">{count}</SidebarMenuBadge>}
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
            {guide && (guide.ended || away !== null && away === guide.next) && <DropdownMenuItem onClick={() => { close(); putAway(null); if (guide.ended) void tellGuide({ ended: false }); }}><SignpostIcon />Go on with the setup</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void signOut().catch(() => {})}><LogOutIcon />Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem></SidebarMenu>
    </SidebarFooter>
  </Sidebar>
    {/* Outside, because what is in the sidebar goes away when it closes on a phone. */}
    <AssistantForm open={making === "assistant"} onOpenChange={open => setMaking(open ? "assistant" : undefined)} />
    <GroupForm open={making === "group"} onOpenChange={open => setMaking(open ? "group" : undefined)} />
  </>;
}

/** The bar on top of every page. On a phone the menu button says that something new is in another conversation. */
export function PageHeader({ title, note, mark, actions }: { title: ReactNode; note?: ReactNode; mark?: Presence; actions?: ReactNode }) {
  const { store, state } = useGroups();
  const news = [useAssistants().some(({ news }) => news), state.groups.some(store.isNew)].includes(true);
  const { stone } = useWho();
  return <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:px-4">
    <span className="relative -ml-1">
      <SidebarTrigger />
      {news && <span className="pointer-events-none absolute top-0.5 right-0.5 md:hidden"><Dot label="Something new in another conversation" /></span>}
    </span>
    {mark && <AssistantMark stone={stone} presence={mark} className="size-8" />}
    <div className="min-w-0 leading-tight">
      <h1 className="truncate font-medium">{title}</h1>
      {note && <p className="truncate text-xs text-muted-foreground">{note}</p>}
    </div>
    <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
  </header>;
}
