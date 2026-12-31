"use client";

import "./drawing.css";
import dynamic from "next/dynamic";
import { useEffect, useId, useRef, useState } from "react";
import { mistakesIn, type Drawn } from "@/lib/drawings";
import { cn } from "@/lib/utils";

/** A chart or another view of little-ui. Its code comes with the first one. */
const View = dynamic(async () => (await import("./drawing-view")).DrawingView, { ssr: false });

type Props = { language: Drawn; source: string; /** Somebody or the assistant is still at it. */ writing?: boolean; className?: string };

/** What a block of Markdown draws. While its text has a mistake, it shows what it drew before, and the text itself if there is nothing yet. */
export function Drawing({ language, source, writing, className }: Props) {
  const [good, setGood] = useState<string>(), [problem, setProblem] = useState<string>();
  useEffect(() => {
    let now = true;
    void mistakesIn(language, source).catch(error => [{ error: true, message: (error as Error).message }]).then(mistakes => {
      if (!now) return;
      const stops = mistakes.find(({ error }) => error);
      setProblem(stops?.message);
      if (!stops) setGood(source);
    });
    return () => { now = false; };
  }, [language, source]);
  const Kind = language === "mermaid" ? Diagram : View;
  return <div className={cn("drawing", className)}>
    {good !== undefined ? <Kind source={good} onProblem={setProblem} /> : problem && !writing ? <pre className="drawing-source">{source}</pre> : <div role="status" className="grid min-h-24 place-items-center text-[13px] text-muted-foreground"><span className="shimmer">Drawing</span></div>}
    {problem && writing !== true && source.trim() && <p className="mt-2 line-clamp-2 text-[13px] text-muted-foreground">{problem.split("\n")[0]}</p>}
  </div>;
}

/** So small a diagram may get. Then it scrolls sideways. */
const smallest = 0.75;

function Diagram({ source, onProblem }: { source: string; onProblem: (problem: string) => void }) {
  const place = useRef<HTMLDivElement>(null), id = `diagram-${useId().replace(/\W/gu, "")}`;
  const [room, setRoom] = useState(0), [picture, setPicture] = useState<{ svg: string; width: number }>();
  useEffect(() => {
    // In steps, because another width can move every box.
    const watcher = new ResizeObserver(([entry]) => setRoom(Math.floor(entry!.contentRect.width / 40) * 40));
    watcher.observe(place.current!);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => {
    if (!room) return;
    let now = true;
    void draw(id, source, room).then(picture => { if (now) setPicture(picture); }, error => { if (now) onProblem((error as Error).message); });
    return () => { now = false; };
  }, [id, source, room, onProblem]);
  return <div ref={place} className="diagram">
    {picture && <div className="mx-auto" style={{ maxWidth: picture.width, minWidth: picture.width * smallest }} dangerouslySetInnerHTML={{ __html: picture.svg }} />}
  </div>;
}

async function draw(id: string, source: string, room: number) {
  const { default: mermaid } = await import("mermaid");
  // The colors are in `drawing.css`. The size of each box comes from the font, so that has to be known here.
  mermaid.initialize({
    startOnLoad: false, theme: "base", themeVariables: { fontFamily: getComputedStyle(document.body).fontFamily, fontSize: "14px" },
    flowchart: { rankSpacing: 36, minNodeWidth: 80, wrappingWidth: 220 }, gantt: { axisFormat: "%-d %b" },
  });
  const { svg, width } = await mermaid.render(id, source, { availableWidth: room });
  return { svg: tidy(svg), width };
}

function tidy(svg: string) {
  const drawing = new DOMParser().parseFromString(svg, "image/svg+xml");
  // A picture from somewhere else would tell its server that somebody is here, and a link would not say where it goes.
  for (const each of drawing.querySelectorAll("image, a")) if (each.localName === "a") each.replaceWith(...each.childNodes); else if (!/^data:image\//u.test(each.getAttribute("href") ?? "")) each.remove();
  // A box that got a color of its own has it in the light and in the dark, so its words are black or white by that color.
  for (const each of drawing.querySelectorAll('.node > [fill]:not(text, [fill^="var"], [fill="none"])')) (each.parentNode as SVGElement).style.fill = `oklch(from ${each.getAttribute("fill")} calc((0.65 - l) * 1000) 0 0)`;
  return new XMLSerializer().serializeToString(drawing);
}
