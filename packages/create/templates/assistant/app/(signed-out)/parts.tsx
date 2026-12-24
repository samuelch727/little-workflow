import Link from "next/link";
import type { ReactNode } from "react";

export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="grid gap-2">
    <h1 className="text-2xl font-medium tracking-tight">{title}</h1>
    {children && <p className="text-muted-foreground">{children}</p>}
  </div>;
}

export function BackToSignIn() {
  return <Link href="/sign-in" className="justify-self-start text-sm font-medium text-muted-foreground underline-offset-4 hover:underline">Back to sign in</Link>;
}
