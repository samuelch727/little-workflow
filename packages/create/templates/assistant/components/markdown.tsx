"use client";

import { useEffect, useState } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

/** How a new word comes in. Words that arrive together follow each other. */
const wordIn = { animation: "blurIn", duration: 350, easing: "ease", stagger: 40, maxBacklogMs: 400 };

/** The assistant's words. It writes Markdown, and globals.css says how that looks. While it is `writing`, each new word goes from soft to sharp. */
export function Markdown({ writing = false, className, children }: { writing?: boolean; className?: string; children: string }) {
  const paused = usePaused(children, writing);
  return <Streamdown controls={false} lineNumbers={false} animated={wordIn} isAnimating={writing} aria-busy={writing || undefined} data-paused={paused || undefined}
    className={cn("markdown text-base leading-relaxed md:text-[15px] md:leading-6", className)}>{children}</Streamdown>;
}

/** True when no new word came for a moment. The page then shows that more follows. */
function usePaused(text: string, writing: boolean) {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (!writing) return;
    const timer = setTimeout(() => setStill(text), 700);
    return () => clearTimeout(timer);
  }, [text, writing]);
  return writing && still === text;
}
