"use client";

import { CheckIcon, PlugIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import type { App } from "@/lib/apps";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";
import { assistantIn } from "../../agents/assistant/shared";
import { signInTo } from "./skills/apps";

/**
 * The assistant needs an app that this person is not signed in to. The app's sign-in page sends them back to this
 * conversation, where they can let it go on. `onAsk` is missing once they went on to something else.
 */
export function ConnectCard({ app, title, chat, onAsk }: { app: string; title: string; chat: string; onAsk?: (text: string) => void }) {
  const { me } = useAssistant();
  const { name } = useWho();
  const [state, setState] = useState<App["state"]>();
  const { busy, error, run } = useWork();
  const shared = assistantIn(chat);
  const owner: Owner = shared ? { kind: "assistant", id: shared } : { kind: "person", id: me.id };
  const asks = !!onAsk, address = `/api/apps/${app}?${new URLSearchParams(owner)}`;
  useEffect(() => {
    if (!asks) return;
    let here = true;
    // Without an answer they can still try to sign in, which says what is wrong.
    void send<App>("GET", address).then(({ state }) => state, () => "connect" as const).then(state => { if (here) setState(state); });
    return () => { here = false; };
  }, [asks, address]);
  const on = state === "on";
  return <div className="grid max-w-md gap-1.5">
    <Item className="rounded-xl bg-card shadow-raised">
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant">{on ? <CheckIcon className="size-4" /> : <PlugIcon className="size-4" />}</ItemMedia>
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        <ItemDescription>{on ? "Connected" : state === "off" ? "Not allowed any more" : `${name} needs your sign-in`}</ItemDescription>
      </ItemContent>
      {onAsk && state && state !== "off" && <ItemActions>{on
        ? <Button onClick={() => onAsk(`${title} is connected. Go on.`)}>Go on</Button>
        : <Button disabled={busy} onClick={() => void run(() => signInTo(app, owner))}>{state === "again" ? "Sign in again" : "Connect"}</Button>}
      </ItemActions>}
    </Item>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}
