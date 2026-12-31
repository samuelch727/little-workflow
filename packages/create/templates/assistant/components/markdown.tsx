"use client";

import NextLink from "next/link";
import { useEffect, useState } from "react";
import { defaultComponents, Streamdown, type Components, type CustomRendererProps } from "streamdown";
import { Drawing } from "@/components/drawing";
import { besideHere, showBeside } from "@/components/side-panel";
import { documentIn } from "@/lib/document-links";
import { drawn, type Drawn } from "@/lib/drawings";
import { cn } from "@/lib/utils";

/** How a new word comes in. Words that arrive together follow each other. */
const wordIn = { animation: "blurIn", duration: 350, easing: "ease", stagger: 40, maxBacklogMs: 400 };

/**
 * A picture from somewhere else is a link. Drawn at once, it would tell its server that somebody is here, and whatever a
 * web page made the assistant write into the address. A link shows the whole address before it opens.
 */
const Link = defaultComponents.a!;
const components: Components = {
  img: ({ src, alt }) => typeof src === "string" ? <Link href={src}>{alt || "Picture"}</Link> : null,
  // A document of this app opens beside the conversation.
  a: ({ node, ...props }) => {
    const document = props.href?.startsWith("/") ? documentIn(props.href) : undefined;
    return document ? <NextLink href={props.href!} className="font-medium text-primary underline" onClick={event => { if (besideHere() && !event.metaKey && !event.ctrlKey) { event.preventDefault(); showBeside("document", document); } }}>{props.children}</NextLink>
      : <Link node={node} {...props} />;
  },
};

/** A flowchart grows line by line while the assistant writes it. */
const DrawnBlock = ({ code, language, isIncomplete }: CustomRendererProps) =>
  <Drawing language={language as Drawn} source={isIncomplete ? code.slice(0, code.lastIndexOf("\n") + 1) : code} writing={isIncomplete} />;
const plugins = { renderers: [{ language: [...drawn], component: DrawnBlock }] };

/** The assistant's words. It writes Markdown, and globals.css says how that looks. While it is `writing`, each new word goes from soft to sharp. */
export function Markdown({ writing = false, className, children }: { writing?: boolean; className?: string; children: string }) {
  const paused = usePaused(children, writing);
  return <Streamdown components={components} plugins={plugins} controls={false} lineNumbers={false} animated={wordIn} isAnimating={writing} aria-busy={writing || undefined} data-paused={paused || undefined}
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
