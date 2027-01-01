"use client";

import type { Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { useEffect, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { showBeside, useBeside } from "@/components/side-panel";
import { About } from "./about";
import { AppPanel } from "./app-panel";
import { DocumentPanel } from "./document-panel";
import { HelperPanel } from "./helpers";
import { PagePanel } from "./page-panel";

/** What is open at the right of the conversation `chat`. Each kind has a component that draws it in a `SidePanel`. */
export function Beside({ chat, opened }: { chat: string; opened?: Chat<UIMessage> }) {
  const open = useBeside();
  useNew(chat, open);
  switch (open?.kind) {
    case "page": return <PagePanel address={open.id} chat={chat} />;
    case "document": return <DocumentPanel key={open.id} address={open.id} />;
    case "app": return <AppPanel key={open.id} id={open.id} />;
    case "helper": return <HelperPanel key={open.id} id={open.id} from={opened} />;
    case "about": return <About />;
    default: return null;
  }
}

/** Opens a page that was just saved or opened in this conversation, or a document or an app that the assistant works on. Not on a small screen, where it would cover the answer. */
function useNew(chat: string, open: ReturnType<typeof useBeside>) {
  const { shown } = useAssistant().state;
  const [before] = useState(shown);
  useEffect(() => {
    if (!shown || shown === before || shown.chat !== chat) return;
    const same = open?.kind === shown.kind && open.id.split("@")[0] === shown.id.split("@")[0];
    // What a helper made never takes the place of what the person looks at meanwhile. It has a card in the conversation.
    const free = !open || same || !shown.byHelper && (open.kind === "page" || open.kind === "document" || open.kind === "app");
    if (free && (same || matchMedia("(min-width: 64rem)").matches)) showBeside(shown.kind, shown.id, { quietly: true });
    // Only something new opens it, so what the person closed stays closed.
  }, [shown]);
}
