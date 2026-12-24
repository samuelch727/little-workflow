"use client";

import { createContext, use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Assistant, type Place, type State } from "@/lib/assistant";
import type { Mine } from "@/lib/chats";
import type { Person } from "@/lib/people";

export type Me = Pick<Person, "name" | "role" | "team">;
type Shared = { assistant: Assistant; state: State; place: Place; me: Me };
const Context = createContext<Shared | null>(null);

/** The signed-in person and their assistant, for every page inside the app. */
export function AssistantProvider({ place, mine, me, children }: { place: Place; mine: Mine; me: Me; children: ReactNode }) {
  const [assistant] = useState(() => new Assistant(place, mine));
  const state = useSyncExternalStore(assistant.subscribe, assistant.read, assistant.read);
  const { kind } = place;
  useEffect(() => {
    if (kind === "none") return;
    const ask = (back?: boolean) => { if (document.visibilityState === "visible") void assistant.refresh({ back }); };
    const came = () => ask(true);
    ask();
    const timer = setInterval(ask, kind === "local" ? 5_000 : 30_000);
    document.addEventListener("visibilitychange", came);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", came);
    };
  }, [assistant, kind]);
  return <Context value={{ assistant, state, place, me }}>{children}</Context>;
}

export function useAssistant() {
  const shared = use(Context);
  if (!shared) throw new Error("useAssistant needs AssistantProvider around it.");
  return shared;
}
