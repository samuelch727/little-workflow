import { useCallback, useEffect, useState } from "react";

type Loaded<Value> = { state: "loading" } | { state: "failed" } | { state: "here"; value: Value };

/** Loads something when the page opens and when the person comes back to the tab. `again` loads it once more. */
export function useLoaded<Value>(load: () => Promise<Value>) {
  const [loaded, setLoaded] = useState<Loaded<Value>>({ state: "loading" });
  const again = useCallback(async () => {
    try {
      const value = await load();
      setLoaded({ state: "here", value });
    } catch {
      // What the page shows already is better than nothing.
      setLoaded(before => before.state === "here" ? before : { state: "failed" });
    }
  }, [load]);
  useEffect(() => {
    void again();
    const came = () => { if (document.visibilityState === "visible") void again(); };
    document.addEventListener("visibilitychange", came);
    return () => document.removeEventListener("visibilitychange", came);
  }, [again]);
  return { ...loaded, again };
}
