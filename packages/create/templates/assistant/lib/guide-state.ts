import { useSyncExternalStore } from "react";
import type { Guide } from "./guide.ts";
import { send } from "./send.ts";

type State = {
  guide: Guide | null;
  /** The step whose card the person put away. The next one shows again. */
  away: number | null;
  /** Why the last click did nothing. */
  problem?: string;
};

const none: State = { guide: null, away: null };
let state = none, running = false;
const listeners = new Set<() => void>();
function set(change: Partial<State>) {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The setup guide, as the pages know it (`lib/guide.ts`). */
export const useGuide = () => useSyncExternalStore(subscribe, () => state, () => none);

/** The guide runs while its cards are on the page. Elsewhere nobody asks for it. */
export function runGuide() {
  running = true;
  void refreshGuide();
  return () => { running = false; };
}

export async function refreshGuide() {
  if (running) await send<Answer>("GET", "/api/guide").then(take, () => {}); // It asks again later.
}

export async function tellGuide(what: { done?: number[]; ended?: boolean; practice?: "start" }) {
  await send<Answer>("POST", "/api/guide", what).then(take, (error: Error) => set({ problem: error.message }));
}

export const putAway = (away: number | null) => set({ away });

type Answer = { guide: Guide | null };
const take = ({ guide }: Answer) => set({ guide, problem: undefined });
