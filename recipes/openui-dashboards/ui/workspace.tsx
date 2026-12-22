"use client";

import { useChat } from "@ai-sdk/react";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { DefaultChatTransport } from "ai";
import { Check, ChevronsUpDown, Menu, Plus, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ApiError, SavedDashboard, Viewer } from "../dashboard/api.ts";
import { hrTools } from "../hr/contracts.ts";
import { viewers } from "../hr/viewers.ts";
import { Composer, Conversation } from "./chat.tsx";
import { drawingFrom } from "./drawing.ts";
import { library } from "./library.tsx";

const starters = [
  "Attrition by department this year",
  "Headcount this year, month by month",
  "Are people taking their annual leave?",
];

type Open = { chat: string; from?: SavedDashboard };

export function Workspace({ viewer, agentUrl }: { viewer: Viewer; agentUrl?: string }) {
  const [saved, setSaved] = useState<SavedDashboard[]>([]);
  const [open, setOpen] = useState<Open>(() => ({ chat: crypto.randomUUID() }));
  const [menu, setMenu] = useState(false);
  const refresh = useCallback(() => call<SavedDashboard[]>("/api/dashboards").then(setSaved, () => {}), []);
  useEffect(() => { void refresh(); }, [refresh]);

  const start = (from?: SavedDashboard) => {
    setOpen({ chat: crypto.randomUUID(), from });
    setMenu(false);
  };
  const list = <Library viewer={viewer} saved={saved} current={open.from?.id} onOpen={start} onNew={() => start()} />;

  return (
    <div className="flex h-dvh">
      <aside className="hidden w-60 shrink-0 border-r bg-sidebar lg:flex">{list}</aside>
      <Desk
        key={open.chat} chat={open.chat} from={open.from} viewer={viewer} agentUrl={agentUrl}
        onSaved={() => void refresh()}
        menu={(
          <Sheet open={menu} onOpenChange={setMenu}>
            <SheetTrigger asChild><Button variant="ghost" size="icon" className="-ml-2 lg:hidden" aria-label="Dashboards"><Menu /></Button></SheetTrigger>
            <SheetContent side="left" className="w-72 gap-0 bg-sidebar p-0">
              <SheetHeader className="sr-only"><SheetTitle>Dashboards</SheetTitle></SheetHeader>
              {list}
            </SheetContent>
          </Sheet>
        )}
      />
    </div>
  );
}

function Library({ viewer, saved, current, onOpen, onNew }: {
  viewer: Viewer; saved: SavedDashboard[]; current?: string; onOpen: (dashboard: SavedDashboard) => void; onNew: () => void;
}) {
  const mine = saved.filter(dashboard => dashboard.owner.id === viewer.id);
  const others = saved.filter(dashboard => dashboard.owner.id !== viewer.id);
  const group = (title: string, items: SavedDashboard[]) => items.length > 0 && (
    <section className="grid gap-0.5">
      <h2 className="px-2 pb-1 text-xs text-muted-foreground">{title}</h2>
      {items.map(dashboard => (
        <Button
          key={dashboard.id} variant="ghost" size="sm" aria-current={dashboard.id === current ? "page" : undefined}
          className="h-auto justify-start px-2 py-1.5 text-left leading-5 font-normal whitespace-normal aria-[current=page]:bg-accent aria-[current=page]:font-medium"
          onClick={() => onOpen(dashboard)}
        >
          {dashboard.title}
        </Button>
      ))}
    </section>
  );
  return (
    <div className="flex h-full w-full flex-col">
      <p className="px-5 pt-5 pb-4 text-sm font-semibold">Pebble Bikes</p>
      <div className="px-3 pb-4">
        <Button variant="outline" size="sm" className="w-full justify-start bg-card shadow-none" onClick={onNew}><Plus />New dashboard</Button>
      </div>
      <nav aria-label="Dashboards" className="grid flex-1 content-start gap-5 overflow-y-auto px-3">
        {group("Yours", mine)}
        {group("Shared with you", others)}
        {saved.length === 0 && <p className="px-2 text-[13px] text-muted-foreground">Dashboards you save show up here.</p>}
      </nav>
      <ViewerMenu viewer={viewer} />
    </div>
  );
}

function ViewerMenu({ viewer }: { viewer: Viewer }) {
  const router = useRouter();
  const signInAs = async (id: string) => {
    await call("/api/viewer", { id });
    router.refresh();
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="m-2 h-auto justify-between px-3 py-2 text-left font-normal">
          <span className="grid leading-5"><span className="text-sm font-medium">{viewer.name}</span><span className="text-xs text-muted-foreground">{viewer.title}</span></span>
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Try the demo as</DropdownMenuLabel>
        {viewers.map(person => (
          <DropdownMenuItem key={person.id} className="justify-between" onSelect={() => { if (person.id !== viewer.id) void signInAs(person.id); }}>
            <span className="grid"><span>{person.name}</span><span className="text-xs text-muted-foreground">{person.title}, sees {person.sees}</span></span>
            {person.id === viewer.id && <Check />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Desk({ chat, from, viewer, agentUrl, menu, onSaved }: {
  chat: string; from?: SavedDashboard; viewer: Viewer; agentUrl?: string; menu: ReactNode; onSaved: () => void;
}) {
  const [record, setRecord] = useState(from);
  const [tab, setTab] = useState<"dashboard" | "chat">("dashboard");
  const [problem, setProblem] = useState<string>();
  const onScreen = useRef(from?.ui);

  const [transport] = useState(() => agentUrl
    ? littleAgent(agentUrl, { user: async () => (await call<{ token: string }>("/api/agent-token", {})).token })
        .transport({ context: () => (onScreen.current ? { dashboard: onScreen.current } : {}) })
    : new DefaultChatTransport({
        api: "/api/chat",
        prepareSendMessagesRequest: ({ messages }) => ({
          body: {
            id: chat, dashboard: onScreen.current,
            messages: messages.map(({ id, role, parts }) => ({ id, role, parts: parts.filter(part => part.type === "text") })),
          },
        }),
      }));
  const { messages, sendMessage, stop, status, error } = useChat({ id: chat, transport });
  const busy = status === "submitted" || status === "streaming";

  const drawing = drawingFrom(messages, busy);
  const ui = drawing?.ui ?? from?.ui;
  const drawingNow = drawing?.streaming === true;
  useEffect(() => { if (ui && !drawingNow) onScreen.current = ui; }, [ui, drawingNow]);
  useEffect(() => { if (drawingNow) setTab("dashboard"); }, [drawingNow]);

  const send = (text: string) => { setProblem(undefined); setTab("chat"); void sendMessage({ text }); };
  const mine = record?.owner.id === viewer.id;
  const unsaved = ui !== undefined && record?.ui !== ui;
  const attempt = async (work: () => Promise<SavedDashboard>) => {
    setProblem(undefined);
    try { setRecord(await work()); onSaved(); } catch (cause) { setProblem((cause as Error).message); }
  };
  const save = () => attempt(() => call("/api/dashboards", { ...(mine ? { id: record!.id } : {}), ui }));
  const share = (shared: boolean) => attempt(() => call(`/api/dashboards/${record!.id}/share`, { shared }));

  if (!ui && messages.length === 0) {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-14 items-center px-4 lg:hidden">{menu}</div>
        <div className="mx-auto grid w-full max-w-xl flex-1 content-center gap-5 px-4 pb-24">
          <h1 className="text-2xl font-semibold tracking-tight text-balance">What do you want to see, {viewer.name.split(" ")[0]}?</h1>
          <Composer placeholder="Describe a dashboard" busy={busy} autoFocus onSend={send} onStop={() => void stop()} />
          <div className="flex flex-wrap gap-2">
            {starters.map(starter => <Button key={starter} variant="outline" size="sm" className="font-normal shadow-none" onClick={() => send(starter)}>{starter}</Button>)}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col lg:flex-row">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:hidden">
        {menu}
        <Tabs value={tab} onValueChange={value => setTab(value as typeof tab)} className="mx-auto">
          <TabsList><TabsTrigger value="dashboard" className="px-4">Dashboard</TabsTrigger><TabsTrigger value="chat" className="px-4">Chat</TabsTrigger></TabsList>
        </Tabs>
        <span aria-hidden className="w-7" />
      </div>

      <section aria-label="Dashboard" className={`min-h-0 min-w-0 flex-1 flex-col lg:flex ${tab === "dashboard" ? "flex" : "hidden"}`}>
        <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 lg:px-8">
          <p className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground"><Users className="size-3.5 shrink-0" />Showing {viewer.sees}</p>
          <div className="ml-auto flex items-center gap-2">
            {problem && <p role="alert" className="text-[13px] text-destructive">{problem}</p>}
            {mine && !unsaved && <ShareMenu shared={record!.shared} onShare={share} />}
            {ui && (unsaved || !mine) && !drawingNow && (
              <Button size="sm" variant={unsaved ? "default" : "outline"} onClick={() => void save()}>{!record ? "Save" : mine ? "Save changes" : "Save a copy"}</Button>
            )}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-5xl px-4 py-6 lg:px-8 lg:py-8">
            {ui ? <Dashboard ui={ui} streaming={drawingNow} onAsk={send} /> : <Blank busy={busy} />}
          </div>
        </div>
      </section>

      <section aria-label="Chat" className={`min-h-0 flex-1 flex-col lg:flex lg:w-96 lg:flex-none lg:border-l ${tab === "chat" ? "flex" : "hidden"}`}>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {messages.length > 0
            ? <Conversation messages={messages} busy={busy} error={error} />
            : <p className="p-4 text-sm text-muted-foreground">Ask about this dashboard, or say what to change.</p>}
        </div>
        <div className="p-3 pt-0"><Composer placeholder={ui ? "Ask for a change" : "Describe a dashboard"} busy={busy} onSend={send} onStop={() => void stop()} /></div>
      </section>
    </main>
  );
}

function ShareMenu({ shared, onShare }: { shared: boolean; onShare: (shared: boolean) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" className="shadow-none">{shared ? "Shared" : "Share"}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="font-normal text-muted-foreground">Everyone gets this layout, filled with only the data they may see.</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onShare(!shared)}>{shared ? "Stop sharing" : "Share with the company"}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The dashboard's queries go from this browser to the HR API, as the person looking at it. */
const toolProvider = Object.fromEntries(hrTools.map(({ name }) => [name, (input: Record<string, unknown>) => call(`/api/hr/${name}`, input)]));

function Dashboard({ ui, streaming, onAsk }: { ui: string; streaming: boolean; onAsk: (text: string) => void }) {
  const onAction = (event: ActionEvent) => {
    if (event.type === "continue_conversation") onAsk(event.humanFriendlyMessage);
  };
  return (
    <Renderer.Root response={ui} library={library} isStreaming={streaming} toolProvider={toolProvider} queryLoader={<></>} onAction={onAction}>
      <Renderer.DefaultContent />
    </Renderer.Root>
  );
}

function Blank({ busy }: { busy: boolean }) {
  return <p className="py-24 text-center text-sm text-muted-foreground">{busy ? "Your dashboard will appear here." : "No dashboard yet."}</p>;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => undefined) as ApiError | undefined;
    throw new Error(failure?.error ?? "That didn’t work. Try again.");
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}
