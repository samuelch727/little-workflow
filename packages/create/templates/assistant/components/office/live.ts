"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { liveKind, type LiveName } from "@/lib/live/kinds";
import { LiveDocument, stillDocument, type Editable, type LiveStatus } from "@/lib/live/session";

/** The documents that this tab has open. One that stands beside the chat and then on its own stays the same one. */
const opened = new Map<string, { document: LiveDocument; users: number }>();

const waiting: LiveStatus = { state: "opening", mayChange: false, saved: true, others: [], assistant: false };
const never = () => () => {};

/** Opens a document for as long as the component is there. With a `version` it is that earlier one, which nobody can change. */
export function useLive(id: string, name: LiveName | undefined, version?: number): { document?: Editable; status: LiveStatus } {
  const [live, setLive] = useState<LiveDocument>();
  const [still, setStill] = useState<Editable>();
  useEffect(() => {
    if (!name) return;
    let here = true, leave = () => {};
    void liveKind(name).then(async kind => {
      if (!here) return;
      if (version !== undefined) {
        const response = await fetch(`/api/documents/${id}/file?version=${version}`);
        const document = await stillDocument(id, kind, new Uint8Array(await response.arrayBuffer()));
        if (here) setStill(document);
        return;
      }
      const held = opened.get(id) ?? { document: new LiveDocument(id, kind), users: 0 };
      opened.set(id, held);
      held.users++;
      setLive(held.document);
      leave = () => {
        held.users--;
        // It may come back in another place at once.
        setTimeout(() => { if (!held.users && opened.get(id) === held) { opened.delete(id); held.document.close(); } }, 1000);
      };
    });
    const stay = (event: BeforeUnloadEvent) => { if (opened.get(id)?.document.isWaiting) event.preventDefault(); };
    window.addEventListener("beforeunload", stay);
    return () => { here = false; leave(); window.removeEventListener("beforeunload", stay); setLive(undefined); setStill(undefined); };
  }, [id, name, version]);
  const status = useSyncExternalStore(live?.watch ?? never, live?.status ?? (() => waiting), () => waiting);
  if (version !== undefined) return { document: still, status: { ...waiting, state: still ? "ready" : "opening" } };
  return { document: live && status.state !== "opening" ? live : undefined, status };
}

/** The color of a person's cursor. It is the same one on every screen, light or dark. */
export const colorOf = (person: string) => colors[[...person].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9973, 7) % colors.length]!;
const colors = ["#6c47d8", "#0c8579", "#b8651a", "#c03f77", "#2f74c4"];
