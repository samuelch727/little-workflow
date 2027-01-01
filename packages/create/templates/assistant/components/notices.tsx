"use client";

import { BellIcon } from "lucide-react";
import { useState } from "react";
import { list, SwitchItem, Words } from "@/components/abilities";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import { useInstall, useNotices, type Hears } from "@/lib/device";
import type { Page } from "@/lib/pages";

const noticesOf = ({ runs }: Page) => runs.flatMap(({ notifies }) => notifies ?? []);
const whenOf = (page: Page) => list(noticesOf(page).map(({ when }) => when), "or");

/** Why nobody can switch it on here. */
const why: Partial<Record<Hears, string>> = {
  install: "On an iPad or iPhone this works in the installed page.",
  address: `This needs an https address for ${name}.`,
  blocked: "This device blocks them. Allow them in its settings.",
  none: "This browser can't show notifications.",
};

/** In the menu of a page. It is off until the person wants it, on each device. */
export function Notifies({ page }: { page: Page }) {
  const { now, error, change } = useNotices(page);
  const notices = noticesOf(page);
  if (!notices.length) return null;
  const reason = now && why[now];
  return <SwitchItem on={now === "on"} off={!now || !!reason} onChange={change}>
    <Words icon={BellIcon} title={`Notifies you when ${whenOf(page)}`} problem={error}>{reason ?? `${notices.map(({ rule }) => `${rule.replace(/\.$/u, "")}. `).join("")}On this device.`}</Words>
  </SwitchItem>;
}

/** Asks once in the installed page, because nobody looks for this in a menu. */
export function AskForNotices({ page }: { page: Page }) {
  const { now, busy, error, change } = useNotices(page);
  const { way } = useInstall();
  const kept = `notices-${page.id}`;
  const [asked, setAsked] = useState(() => localStorage.getItem(kept) !== null);
  if (asked || way !== "installed" || now !== "off" || !noticesOf(page).length) return null;
  const done = () => { localStorage.setItem(kept, "asked"); setAsked(true); };
  return <div className="flex flex-wrap items-center justify-end gap-2 border-b bg-muted/50 py-2 pr-2 pl-4 text-sm md:pl-8">
    <p className="mr-auto max-md:w-full" role={error ? "alert" : undefined}>{error ?? `Get a notification when ${whenOf(page)}?`}</p>
    <Button size="sm" variant="ghost" className="max-md:h-10" onClick={done}>No</Button>
    <Button size="sm" className="max-md:h-10" disabled={busy} onClick={() => void change(true)}><BellIcon />Notify me</Button>
  </div>;
}
