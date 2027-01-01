import { snapdom } from "@zumer/snapdom";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { fontsIn } from "./fonts";
import type { Pages } from "./pages";

export type Drawn = { box: HTMLElement; close(): void };

/** Draws something where nobody sees it. It is in the window and not quite invisible, because much waits with its work until somebody can see it. */
export function draw(node: ReactNode, { width, height = innerHeight, light = false }: { width: number; height?: number; light?: boolean }): Drawn {
  const box = document.createElement("div");
  box.inert = true;
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = `position: fixed; inset: 0 auto auto 0; width: ${width}px; height: ${height}px; overflow: auto; scrollbar-width: none; opacity: 0.001; pointer-events: none; z-index: -1; ${light ? "color-scheme: light" : ""}`;
  document.body.append(box);
  const root = createRoot(box);
  root.render(node);
  return { box, close: () => { root.unmount(); box.remove(); } };
}

export const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
/** Something that waits for its data says so, or it pulses. The place of a chart, an icon or a diagram is empty until its code is there. */
export const waits = (box: HTMLElement) => box.querySelector("[aria-busy=true], [role=status]:is([aria-label=Loading], .drawing *), figure > [dir=ltr]:empty, :is(.lui-icon, .diagram):empty") !== null
  || box.getAnimations({ subtree: true }).some(each => each instanceof CSSAnimation && /pulse$/u.test(each.animationName));

/** Nobody watches, so what slides or fades in is there at once. */
export const finishMoves = (box: HTMLElement) => { for (const each of box.getAnimations({ subtree: true })) if (each.playState === "running" && Number.isFinite(each.effect?.getComputedTiming().endTime)) each.finish(); };

/** Waits until all of it is there and nothing moves any more. False when a part still loads after 20 seconds. */
export async function settled(box: HTMLElement, there: () => unknown = () => true) {
  const begun = performance.now();
  let changed = begun;
  const observer = new MutationObserver(() => { changed = performance.now(); });
  observer.observe(box, { subtree: true, childList: true, characterData: true, attributes: true });
  try {
    for (;;) {
      await frame();
      const now = performance.now();
      if (now - begun > 20_000) return false;
      finishMoves(box);
      if (!there() || waits(box) || [...box.querySelectorAll("img")].some(({ complete }) => !complete) || now - changed < 300) continue;
      await document.fonts.ready;
      return true;
    }
  } finally { observer.disconnect(); }
}

type Part = { x: number; y: number; width: number; height: number };
/** A picture of an element, or of a part of it. */
export async function pictureOf(element: HTMLElement, { scale = 1, part, color = "#ffffff" }: { scale?: number; part?: Part; color?: string } = {}) {
  const { left, top } = element.getBoundingClientRect();
  const drawn = await snapdom(element, {
    dpr: 1, embedFonts: true, localFonts: fontsIn(element),
    ...part && { clip: { x: left + scrollX + part.x, y: top + scrollY + part.y, width: part.width, height: part.height } },
  });
  const image = new Image(), canvas = document.createElement("canvas"), pen = canvas.getContext("2d", { willReadFrequently: true })!;
  image.src = drawn.toRaw();
  await image.decode();
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  // A browser says that the picture is there before it has read all the fonts in it, and leaves those letters out. So it is drawn until it stays the same.
  for (let before: Uint32Array | undefined; ;) {
    pen.fillStyle = color;
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    const now = new Uint32Array(pen.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
    if (before?.every((pixel, at) => pixel === now[at])) return canvas;
    before = now;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** What is taller than this comes in several pictures. */
const tall = 1200;
/** What stands on the edge between two of them is whole on the first. */
const more = 40;

/** Something of any height, in pieces from the top to the bottom. */
export function piecesOf(element: HTMLElement, close: () => void, color?: string): Pages {
  const { width, height } = element.getBoundingClientRect(), count = height <= tall + more ? 1 : Math.ceil((height - more) / tall);
  return {
    count, close, name: number => `Part ${number}`,
    page: number => pictureOf(element, { color, ...count > 1 && { part: { x: 0, y: (number - 1) * tall, width, height: Math.min(tall + more, height - (number - 1) * tall) } } }),
  };
}
