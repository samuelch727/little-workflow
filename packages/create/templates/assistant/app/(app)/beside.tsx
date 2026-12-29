"use client";

import type { Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { useEffect, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { showBeside, useBeside } from "@/components/side-panel";
import { About } from "./about";
import { HelperPanel } from "./helpers";
import { PagePanel } from "./page-panel";

/** What is open at the right of the conversation `chat`. Each kind has a component that draws it in a `SidePanel`. */
export function Beside({ chat, opened }: { chat: string; opened?: Chat<UIMessage> }) {
  const open = useBeside();
  useNewPage(chat, !open || open.kind === "page");
  switch (open?.kind) {
    case "page": return <PagePanel address={open.id} />;
    case "helper": return <HelperPanel key={open.id} id={open.id} from={opened} />;
    case "about": return <About />;
    default: return null;
  }
}

/** Opens a page that was just saved or opened in this conversation. Not on a small screen, where it would cover the answer. */
function useNewPage(chat: string, free: boolean) {
  const { shown } = useAssistant().state;
  const [before] = useState(shown);
  useEffect(() => {
    if (free && shown && shown !== before && shown.chat === chat && matchMedia("(min-width: 64rem)").matches) showBeside("page", shown.address, { quietly: true });
    // Only a new page opens it, so one that the person closed stays closed.
  }, [shown]);
}
