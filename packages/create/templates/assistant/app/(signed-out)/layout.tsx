import type { ReactNode } from "react";
import { Brand } from "@/components/brand";
import { Ripples } from "@/components/ripples";
import { company } from "@/lib/brand";

/** Every page a signed-out person can see. One form, one button. */
export default function SignedOutLayout({ children }: { children: ReactNode }) {
  return <div className="flex min-h-dvh flex-col bg-background lg:grid lg:grid-cols-2">
    <Ripples className="h-48 shrink-0 lg:order-2 lg:h-auto" />
    <main className="flex flex-1 flex-col p-6 lg:p-8">
      <Brand company={company} />
      <div className="mx-auto w-full max-w-sm py-8 lg:my-auto">{children}</div>
    </main>
  </div>;
}
