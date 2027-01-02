import { frameSpec } from "@little-ui/catalog";
import { defineComponent, defineReactCatalog, type ComponentPropsOf } from "@little-ui/react";
import { PageView, type SavedPage } from "@little-ui/react/chat";
import { useEffect, useState } from "react";
import { interfaces } from "@/lib/interfaces";
import { cn } from "@/lib/utils";
import { InPage } from "../page-files";
import { frame, isScene } from "../scene";
import { draw, piecesOf, settled } from "./drawn";
import { hearShots, watched, type Shot } from "./frame";
import type { Pages } from "./pages";

/** An interface that the assistant drew, or a page. `phone` shows it as wide as on a phone. */
export async function viewPages({ page, source, data }: { page?: string } & Pick<SavedPage, "source" | "data">, { phone = false } = {}): Promise<Pages> {
  const problems = new Set<string>(), scene = isScene(source), waiting = new Set<string>(), isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const Player = frame.component;
  /** A game, with a picture of itself over it once that is there. */
  function Watched({ html, ...props }: ComponentPropsOf<typeof frameSpec>) {
    const [name] = useState(() => crypto.randomUUID()), [shot, setShot] = useState<Shot>();
    useEffect(() => {
      if (html === undefined || isStill) return;
      waiting.add(name);
      const end = hearShots((from, shot) => { if (from !== name) return; if (shot.problem) problems.add(`No picture of "${props.label}": ${shot.problem}`); setShot(shot); setTimeout(() => waiting.delete(name)); });
      return () => { end(); waiting.delete(name); };
    }, [html, name, props.label]);
    return <div className={cn("relative w-full", shot?.picture && "[&_iframe]:hidden")}><Player {...props} html={html && watched(html, name)} />{shot?.picture && <img alt="" src={shot.picture} className="absolute inset-x-0 top-0 w-full" />}</div>;
  }
  const catalog = defineReactCatalog([...Object.values(interfaces.catalog.components).filter(each => each !== frame), defineComponent(frameSpec, Watched)]);
  const end = keepDrawings();
  const { box, close } = draw(
    <InPage value={page}><PageView {...interfaces} catalog={catalog} page={{ id: "look", version: 1, source, ...data !== undefined && { data } }} onDiagnostic={({ message }) => problems.add(message)} className={cn("interface", scene ? "scene" : "p-4")} /></InPage>,
    { width: phone ? 390 : 800 },
  );
  const drawn = () => box.firstElementChild as HTMLElement | null;
  const whole = await settled(box, () => drawn() && !waiting.size);
  await stands(box);
  end();
  if (isStill && box.querySelector("iframe, .scene")) problems.add("This person's computer asks for less motion, so a game waits here for a press on Start.");
  return { ...piecesOf(drawn()!, close, getComputedStyle(document.body).backgroundColor), notes: [...problems, ...whole ? [] : ["A part of it was still loading."]] };
}

/** A map draws in a way that nothing can be read from it later. While this is on, new ones keep what they drew. */
function keepDrawings() {
  const canvas = HTMLCanvasElement.prototype, before = canvas.getContext;
  canvas.getContext = function (this: HTMLCanvasElement, kind: string, options?: object) { return before.call(this, kind, kind.startsWith("webgl") ? { ...options, preserveDrawingBuffer: true } : options); } as typeof before;
  return () => { canvas.getContext = before; };
}
/** Waits until a map has its streets: the same picture twice, or 10 seconds. */
async function stands(box: HTMLElement) {
  let before = "";
  for (let tries = 0; tries < 15; tries++) {
    const now = [...box.querySelectorAll("canvas")].map(canvas => canvas.toDataURL()).join();
    if (now === before) return;
    before = now;
    await new Promise(resolve => setTimeout(resolve, 700));
  }
}
