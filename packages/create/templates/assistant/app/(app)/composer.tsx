"use client";

import { ArrowUpIcon, SquareIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";

type Props = {
  /** The box's id on the page. */
  id: string;
  /** Who reads the message. */
  to: string;
  value: string;
  busy?: boolean;
  /** The person can also write while an answer is coming. The button stops the answer until there are words to send. */
  interrupts?: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop?: () => void;
  /** More for the box itself. A key that `onKeyDown` takes does nothing else. */
  box?: ComponentProps<"textarea">;
  /** Stands above the words. */
  children?: ReactNode;
};

/** Puts the cursor in a message box. */
export const toMessage = (id: string) => document.getElementById(id)?.focus();

export function Composer({ id, to, value, busy = false, interrupts, onChange, onSend, onStop, box, children }: Props) {
  const stops = busy && !(interrupts && value.trim());
  return <form onSubmit={event => { event.preventDefault(); if (stops) onStop?.(); else onSend(); }}
    className="cursor-text rounded-2xl bg-card shadow-raised transition-shadow duration-150 focus-within:shadow-[0_0_0_1px_var(--ring),0_0_0_4px_color-mix(in_srgb,var(--ring)_14%,transparent)]"
    onClick={event => { if (event.target === event.currentTarget) toMessage(id); }}>
    {children}
    <textarea placeholder={`Message ${to}`} {...box} id={id} aria-label={`Message ${to}`} rows={1} value={value}
      className="block field-sizing-content max-h-48 min-h-12 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-base outline-none placeholder:text-muted-foreground md:text-[15px]"
      // The cursor goes behind a message that was started for the person.
      ref={area => { if (area?.value && document.activeElement === document.body) { area.focus(); area.setSelectionRange(area.value.length, area.value.length); } }}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        box?.onKeyDown?.(event);
        if (!event.defaultPrevented && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!stops) onSend(); }
      }} />
    <div className="pointer-events-none flex justify-end px-2.5 pb-2.5">
      <Button type="submit" size="icon" aria-label={stops ? "Stop" : "Send"} disabled={!busy && !value.trim()} className="swap pointer-events-auto place-items-center rounded-lg active:scale-95">
        <ArrowUpIcon data-off={stops || undefined} /><SquareIcon data-off={!stops || undefined} className="size-3 fill-current" />
      </Button>
    </div>
  </form>;
}
