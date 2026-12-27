"use client";

import { XIcon } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

const name = "beside";

/**
 * What stands beside the conversation, such as `page:4f1c`. It is in the page's address, so a reload keeps it and
 * Back closes it. There is one at a time.
 */
export function useBeside() {
  const [, kind, id] = /^([a-z]+):(.+)$/u.exec(useSearchParams().get(name) ?? "") ?? [];
  return kind && id ? { kind, id } : undefined;
}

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
  /** Stays in place under the part that scrolls, for example a message box. */
  footer?: ReactNode;
  onClose?: () => void;
  children: ReactNode;
};

/** A second column at the right of the conversation. On a small screen it covers the conversation. */
export function SidePanel({ title, note, actions, footer, onClose = closeBeside, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    // Where it covers the conversation, the keyboard has to go on in here.
    if (!matchMedia("(min-width: 64rem)").matches) panel.current?.focus();
  }, []);
  return <aside ref={panel} tabIndex={-1} aria-label={title} onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented) onClose(); }}
    className="beside flex min-h-0 flex-col bg-background outline-none max-lg:fixed max-lg:inset-0 max-lg:z-40 lg:w-[min(56%,60rem)] lg:shrink-0 lg:border-l">
    <header className="flex h-14 shrink-0 items-center gap-1 border-b pr-2 pl-4">
      <div className="mr-auto min-w-0 leading-tight">
        <h2 className="truncate font-medium">{title}</h2>
        {note && <div className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">{note}</div>}
      </div>
      {actions}
      <Button variant="ghost" size="icon" aria-label="Close" className="max-md:size-10" onClick={onClose}><XIcon /></Button>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    {footer && <div className="shrink-0 px-4 pb-4">{footer}</div>}
  </aside>;
}
