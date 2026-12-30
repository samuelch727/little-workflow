"use client";

import { XIcon } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { DialogArea } from "@/components/dialog-area";
import { FullScreenBar, FullScreenButton, useFullScreen } from "@/components/full-screen";
import { PanelEdge, usePanelWidth } from "@/components/panel-edge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const name = "beside";

/**
 * What stands beside the conversation, such as `page:4f1c`. It is in the page's address, so a reload keeps it and
 * Back closes it. There is one at a time.
 */
export function useBeside() {
  const [, kind, id] = /^([a-z]+):(.+)$/u.exec(useSearchParams().get(name) ?? "") ?? [];
  return kind && id ? { kind, id } : undefined;
}

/** Whether this page has a place beside a conversation. */
export const besideHere = () => document.querySelector("[data-beside]") !== null;

/** Opens something beside the conversation. `quietly` is for what the person did not click, so Back does not stop there. */
export function showBeside(kind: string, id: string, { quietly = false } = {}) {
  change(`${kind}:${id}`, quietly);
}

export const closeBeside = () => change(undefined, true);

function change(value: string | undefined, replace: boolean) {
  const address = new URL(window.location.href);
  if (value) address.searchParams.set(name, value);
  else address.searchParams.delete(name);
  window.history[replace ? "replaceState" : "pushState"](null, "", address);
}

type Props = {
  title: string;
  /** One quiet line under the title. */
  note?: ReactNode;
  actions?: ReactNode;
  /** For a list. The conversation keeps most of the screen. */
  narrow?: boolean;
  /** For what is worth the whole screen, such as a page. */
  fills?: boolean;
  /** Stays in place under the part that scrolls, for example a message box. */
  footer?: ReactNode;
  onClose?: () => void;
  children: ReactNode;
};

/**
 * A second column at the right of the conversation. The person pulls its edge to make it wider or narrower. On a small
 * screen it covers the conversation.
 */
export function SidePanel({ title, note, actions, narrow, fills, footer, onClose = closeBeside, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  const [full, setFull] = useFullScreen();
  const [width, setWidth] = usePanelWidth(narrow ? "narrow" : "wide");
  useEffect(() => {
    // Where it covers the conversation, the keyboard has to go on in here.
    if (!matchMedia("(min-width: 64rem)").matches) panel.current?.focus();
  }, []);
  // A narrow one has no room for a dialog.
  return <DialogArea value={narrow ? undefined : panel}><aside ref={panel} tabIndex={-1} aria-label={title} onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented && !full) onClose(); }}
    style={width === undefined ? undefined : { "--panel": `${width}%` } as CSSProperties}
    className={cn("beside flex min-h-0 flex-col bg-background outline-none", !narrow && "dialog-area", full ? "full-screen" : ["max-lg:fixed max-lg:inset-0 max-lg:z-40 lg:relative lg:max-w-[calc(100%-22rem)] lg:min-w-72 lg:shrink-0 lg:border-l", narrow ? "lg:w-(--panel,21rem)" : "lg:w-(--panel,min(56%,60rem))"])}>
    {!full && <PanelEdge panel={panel} width={width} onWidth={setWidth} />}
    {full ? <FullScreenBar title={title} onLeave={() => setFull(false)} /> : <header className="flex h-14 shrink-0 items-center gap-1 border-b pr-2 pl-4">
      <div className="mr-auto min-w-0 leading-tight">
        <h2 className="truncate font-medium">{title}</h2>
        {note && <div className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">{note}</div>}
      </div>
      {actions}
      {/* On a small screen it covers everything already. */}
      {fills && <FullScreenButton full={false} onChange={setFull} className="max-lg:hidden" />}
      <Button variant="ghost" size="icon" aria-label="Close" className="max-md:size-10" onClick={onClose}><XIcon /></Button>
    </header>}
    <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    {footer && <div className="shrink-0 px-4 pb-4">{footer}</div>}
  </aside></DialogArea>;
}
