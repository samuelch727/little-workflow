"use client";

import { createContext, use, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Groups, type GroupsState } from "@/lib/group-store";
import type { Group } from "@/lib/groups";

const Context = createContext<{ store: Groups; state: GroupsState } | null>(null);

/** The group chats of the signed-in person `me`. What happens in them comes in while the person looks at this tab. */
export function GroupsProvider({ groups, me, children }: { groups: Group[]; me: string; children: ReactNode }) {
  const [store] = useState(() => new Groups(groups, me));
  const state = useSyncExternalStore(store.subscribe, store.read, store.read);
  useEffect(() => {
    let looking = new AbortController();
    const follow = () => {
      looking.abort();
      if (document.visibilityState !== "visible") return store.pause();
      looking = new AbortController();
      void store.follow(looking.signal);
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      looking.abort();
      document.removeEventListener("visibilitychange", follow);
    };
  }, [store]);
  return <Context value={{ store, state }}>{children}</Context>;
}

export function useGroups() {
  const shared = use(Context);
  if (!shared) throw new Error("useGroups needs GroupsProvider around it.");
  return shared;
}
