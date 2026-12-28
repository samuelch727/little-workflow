import type { ReactNode } from "react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** Says that an answer is missing, above the message box, and asks for it again. */
export function Again({ serious, onAgain, children }: { serious?: boolean; onAgain: () => void; children: ReactNode }) {
  return <Alert variant={serious ? "destructive" : "default"} className="min-h-12 items-center">
    <AlertDescription>{children}</AlertDescription>
    <AlertAction className="top-1/2 -translate-y-1/2"><Button size="sm" variant="outline" onClick={onAgain}>{serious ? "Try again" : "Ask again"}</Button></AlertAction>
  </Alert>;
}
