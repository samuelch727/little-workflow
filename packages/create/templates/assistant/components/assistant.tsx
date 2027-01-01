"use client";

import { createContext, use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Assistant, whoIs, type Place, type State } from "@/lib/assistant";
import type { Mine } from "@/lib/chats";
import type { Person } from "@/lib/people";
import { own } from "@/lib/places";

export type Me = Pick<Person, "id" | "name" | "role" | "team">;
type Shared = { assistant: Assistant; state: State; place: Place; me: Me };
const Context = createContext<Shared | null>(null);

/** The signed-in person and their assistants, for every page inside the app. */
export function AssistantProvider({ place, mine, me, children }: { place: Place; mine: Mine; me: Me; children: ReactNode }) {
  const [assistant] = useState(() => new Assistant(place, mine));
  const state = useSyncExternalStore(assistant.subscribe, assistant.read, assistant.read);
  const { kind } = place;
  useEffect(() => {
    if (kind === "none") return;
    const ask = (back?: boolean) => { if (document.visibilityState === "visible") void assistant.refresh({ back }); };
    const came = () => document.visibilityState === "hidden" ? assistant.leave() : ask(true);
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

type Who = NonNullable<ReturnType<typeof whoIs>>;
const WhoContext = createContext<Who>(whoIs({ assistants: [] }, own)!);

/** Which assistant this part of the page is about. What is inside has its color. */
export function Whose({ who, className, children }: { who: Who; className?: string; children: ReactNode }) {
  return <WhoContext value={who}><div data-stone={who.stone} className={className}>{children}</div></WhoContext>;
}

/** The assistant this part of the page is about. Outside of `Whose` it is the person's own. */
export const useWho = () => use(WhoContext);
