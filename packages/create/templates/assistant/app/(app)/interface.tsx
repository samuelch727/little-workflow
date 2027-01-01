"use client";

import { GenerativeView, type GenerativeChat, type PageDraft, type SavedPage } from "@little-ui/react/chat";
import { CheckIcon, ChevronRightIcon, LayoutGridIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { FullScreenBar, FullScreenButton, useFullScreen } from "@/components/full-screen";
import { EditButton, Pointing } from "@/components/pointing/pointing";
import { isScene, useFills } from "@/components/scene";
import { showBeside, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { isClosed, pageAddress } from "@/lib/assistant";
import type { Entry } from "@/lib/entries";
import { useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

/** Something the assistant drew, in its place in the conversation. It works while the assistant still writes it. */
export function Interface({ entry: { ui: name, title, part, message, writing }, ui, chat }: { entry: Extract<Entry, { kind: "view" }>; ui: GenerativeChat; chat: string }) {
  const { stone } = useWho();
  const { assistant, state } = useAssistant();
  const [pointing, setPointing] = useState(false);
  const drawn = ui.interfaces.get(`${message.id}/${name}`);
  const done = !writing && drawn?.program?.complete;
  const place = useRef<HTMLDivElement>(null);
  const [full, setFull] = useFullScreen();
  // It leaves its place empty while it fills the screen, so the conversation doesn't move.
  const [height, setHeight] = useState(0);
  const scene = isScene(drawn?.source);
  const fills = useFills(drawn?.source);
  const open = done && !isClosed(state, chat);
  const fill = () => { setHeight(place.current!.offsetHeight); setFull(true); };
  return <div ref={place} style={full ? { height } : undefined}>
    <div className={cn("flex flex-col overflow-hidden rounded-xl bg-card shadow-raised", full && "full-screen")}>
      {full && <FullScreenBar title={title} onLeave={() => setFull(false)} />}
      <div className={cn("relative flex flex-col", full && "min-h-0 flex-1")}>
      <GenerativeView ui={ui} message={message} part={part} className={cn("interface", scene ? ["scene", full && "scene-fills"] : full ? "min-h-0 flex-1 overflow-y-auto px-[max(1rem,calc(50%-39rem))] py-6 md:py-8" : "p-4")} />
      <Pointing at={`#${name}`} title={title} on={pointing && !full} working={state.working.includes(chat)} onLeave={() => setPointing(false)} onSay={text => void assistant.tell(chat, text)} />
      </div>
      <div className={cn("flex items-center border-t bg-muted/40 py-2 pr-1.5 pl-2.5", full && "hidden")}>
        <div className="swap min-w-0 flex-1 items-center">
          <p data-off={!writing || undefined} className="flex items-center gap-2 px-1 text-[13px] text-muted-foreground"><AssistantMark stone={stone} presence="working" className="size-4" /><span className="shimmer">Drawing</span></p>
          <div data-off={!done || undefined} inert={!done}>{drawn && <Keep chat={chat} source={drawn.source} data={drawn.data} title={title} />}</div>
        </div>
        {open && <EditButton on={pointing} onChange={setPointing} className="h-7 px-2 text-[13px] max-md:h-10" />}
        {done && fills && <FullScreenButton small full={false} onChange={fill} />}
      </div>
    </div>
  </div>;
}

/** Keeps the interface as a page, with a name the person can change first. */
function Keep({ chat, source, data, title }: { chat: string } & PageDraft) {
  const { assistant } = useAssistant();
  const { busy, error, run } = useWork();
  const [naming, setNaming] = useState(false);
  const [saved, setSaved] = useState<SavedPage>();
  if (saved) return <p className="flex h-7 items-center gap-2 pl-1 text-[13px]">
    <CheckIcon className="size-3.5" />Saved as a page<Button size="sm" variant="ghost" className="ml-auto" onClick={() => showBeside("page", pageAddress(saved.id, saved.version))}>Open<ChevronRightIcon /></Button>
  </p>;
  if (!naming) return <Button size="sm" variant="ghost" onClick={() => setNaming(true)}><LayoutGridIcon />Save as a page</Button>;
  return <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("title")).trim();
    if (name) void run(async () => setSaved(await assistant.pagesFrom(chat).save({ title: name, source, data })));
  }} onKeyDown={event => { if (event.key === "Escape") setNaming(false); }}>
    <Input name="title" aria-label="Name of the page" defaultValue={title} required autoFocus onFocus={event => event.currentTarget.select()} className="h-7 min-w-40 flex-1 max-md:h-10" />
    <Button size="sm" type="submit" disabled={busy} className="max-md:h-10">Save</Button>
    <Button size="sm" type="button" variant="ghost" className="max-md:h-10" onClick={() => setNaming(false)}>Cancel</Button>
    <FieldError className="w-full">{error}</FieldError>
  </form>;
}

/** Stands in the conversation for a page that is beside it. */
export function PageCard({ entry: { page, title, version } }: { entry: Extract<Entry, { kind: "page" }> }) {
  const beside = useBeside();
  const address = pageAddress(page, version);
  const open = beside?.kind === "page" && beside.id === address;
  return <Item className={cn("max-w-md cursor-pointer rounded-xl bg-card text-left transition-shadow duration-200 hover:bg-muted/50", open ? "shadow-[0_0_0_1.5px_color-mix(in_srgb,var(--assistant)_55%,transparent)]" : "shadow-raised")}
    render={<button type="button" aria-pressed={open} onClick={() => showBeside("page", address)} />}>
    <ItemMedia className="size-10 rounded-lg bg-assistant-soft text-assistant"><LayoutGridIcon className="size-5" /></ItemMedia>
    <ItemContent><ItemTitle>{title}</ItemTitle><ItemDescription>{version > 1 ? `Page, version ${version}` : "Page"}</ItemDescription></ItemContent>
    <ItemActions><ChevronRightIcon className="size-4 text-muted-foreground" /></ItemActions>
  </Item>;
}
