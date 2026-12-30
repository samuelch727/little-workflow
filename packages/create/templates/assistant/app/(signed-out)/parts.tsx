import Link from "next/link";
import type { ReactNode } from "react";
import { assistant } from "@/lib/brand";

export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="grid gap-2">
    <h1 className="text-2xl font-medium tracking-tight">{title}</h1>
    {children && <p className="text-muted-foreground">{children}</p>}
  </div>;
}

export function BackToSignIn() {
  return <Link href="/sign-in" className="justify-self-start text-sm font-medium text-muted-foreground underline-offset-4 hover:underline">Back to sign in</Link>;
}

/** Step 4 of the setup guide (`lib/guide.ts`). LittleDB sends the person here. */
export function GuideNote() {
  return <aside className="mb-8 grid gap-1 rounded-xl bg-muted/60 px-4 py-3 text-sm">
    <p className="flex justify-between gap-3 text-xs text-muted-foreground"><span>Set up {assistant}</span><span className="tabular-nums">4 of 12</span></p>
    <p><span className="font-medium">Make your account.</span> It is only for {assistant}, on this computer. LittleDB doesn't know it.</p>
  </aside>;
}
