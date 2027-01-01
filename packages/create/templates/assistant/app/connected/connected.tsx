"use client";

import { CheckIcon, CircleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { channel, comesBackTo } from "@/components/built-app";
import { Button } from "@/components/ui/button";

/** Tells the conversation that the person is back, and closes this window. Where the sign-in had no window of its own, it goes back to the conversation. */
export function Connected({ title = "the app", problem }: { title?: string; problem?: string }) {
  const [back, setBack] = useState<string>();
  useEffect(() => {
    const others = channel();
    others.postMessage("changed");
    others.close();
    const from = sessionStorage.getItem(comesBackTo);
    sessionStorage.removeItem(comesBackTo);
    if (from) setBack(from);
    if (problem) return;
    if (from) window.location.replace(from);
    else window.close();
  }, []);
  return <main className="grid min-h-dvh place-content-center justify-items-center gap-4 p-6 text-center">
    <span className="grid size-12 place-items-center rounded-full bg-muted">{problem ? <CircleAlertIcon className="size-5 text-destructive" /> : <CheckIcon className="size-5" />}</span>
    <h1 className="text-xl font-medium">{problem ? `Signing in to ${title} didn't work` : `You are signed in to ${title}`}</h1>
    <p className="max-w-sm wrap-anywhere text-muted-foreground">{problem ?? "You can close this window."}</p>
    {problem && <Button variant="outline" onClick={() => back ? window.location.assign(back) : window.close()}>Go back</Button>}
  </main>;
}
