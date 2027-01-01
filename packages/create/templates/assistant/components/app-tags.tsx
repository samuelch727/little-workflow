"use client";

import { useEffect, useState } from "react";
import type { AppTag, Writing } from "@/lib/app-tags";
import { piecesOf } from "@/lib/tags";
import { send } from "@/lib/send";
import { cn } from "@/lib/utils";

type Asked = { at: number; apps: AppTag[]; now: Promise<AppTag[]> };
/** What was asked for, by the address. Each chat has its own. */
const asked = new Map<string, Asked>();
/** So an app that was connected a moment ago is there too. */
const freshFor = 20_000;

/** The apps that a person can tag in this chat. They are asked for once they are `wanted`, and none until they are there. */
export function useAppTags({ assistant, group }: Writing, wanted: boolean) {
  const path = `/api/apps?${new URLSearchParams(group ? { group } : assistant ? { assistant } : {})}`;
  const [apps, setApps] = useState(asked.get(path)?.apps ?? []);
  useEffect(() => {
    if (!wanted) return;
    let here = true;
    let known = asked.get(path);
    if (!known || Date.now() - known.at > freshFor) {
      const before = known?.apps ?? [];
      // Without an answer a tag is only a word, and the assistant reads it all the same.
      const now = send<{ apps: AppTag[] }>("GET", path).then(({ apps }) => apps, () => before);
      known = { at: Date.now(), apps: before, now };
      asked.set(path, known);
      const mine = known;
      void now.then(apps => { mine.apps = apps; });
    }
    setApps(known.apps);
    void known.now.then(apps => { if (here) setApps(apps); });
    return () => { here = false; };
  }, [path, wanted]);
  return apps;
}

/** What a person wrote to an assistant, with the apps that they tagged. */
export function Tagged({ text, ...chat }: Writing & { text: string }) {
  const apps = useAppTags(chat, text.includes("@"));
  return piecesOf(text, apps).map(({ text, tag }, at) => tag ? <AppName key={at}>{text}</AppName> : text);
}

export const AppName = ({ children }: { children: string }) => <span className="rounded bg-foreground/8 px-1 font-medium">{children}</span>;

/** An app has no picture of its own here, so it shows its first letter. */
export const AppInitial = ({ of, className }: { of: string; className?: string }) =>
  <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-sm font-medium text-muted-foreground", className)}>{[...of][0]?.toUpperCase()}</span>;
