import { toolContent, type ToolContentPart } from "@little-stack/littledb/agents/client";
import type { Step } from "../../agents/assistant/try.ts";
import { inTurn, mostBytes, smallest, type Sight } from "../looking/look";
import type { Trial, Tried } from "./inside";

/** What the assistant uses: a page or an interface, with its data. */
export type Thing = Extract<Sight, { kind: "interface" }>;
export type Way = { steps: Step[]; phone?: boolean };

/** Opens it in a frame of its own, where nobody sees it, uses it there and says what happened. */
export const tryOut = ({ name, source, data }: Thing, { steps, phone }: Way) => inTurn(async () => {
  const frame = document.createElement("iframe");
  Object.assign(frame, { src: "/try", title: "", tabIndex: -1 });
  frame.setAttribute("aria-hidden", "true");
  // It is in the window and not quite invisible, because a browser lets a game stand still that nobody can see.
  frame.style.cssText = `position: fixed; inset: 0 auto auto 0; width: ${phone ? 390 : 800}px; height: 900px; border: 0; opacity: 0.001; pointer-events: none; z-index: -1`;
  document.body.append(frame);
  try {
    const { text, pictures } = await (await opened(frame))({ source, data, steps });
    const parts: ToolContentPart[] = [{ type: "text", text: `${name}, ${phone ? "as on a phone" : "as on a computer"}. You used a copy of it.\n\n${text}` }];
    const shown = await Promise.all(pictures.map(async ({ name, picture }) => ({ name, data: await smallest(ownCopy(picture)) })));
    // When not all of them fit, the last ones say more.
    while (shown.length > 1 && shown.reduce((sum, { data }) => sum + data.size, 0) > mostBytes) parts.push({ type: "text", text: `No room was left for the picture of step ${shown.shift()!.name}` });
    for (const { name, data } of shown) parts.push({ type: "text", text: `${name}:` }, { type: "file", data });
    return toolContent(parts);
  } finally { frame.remove(); }
});

async function opened(frame: HTMLIFrameElement): Promise<(trial: Trial) => Promise<Tried>> {
  for (const begun = performance.now(); performance.now() - begun < 30_000;) {
    const { tryInside } = frame.contentWindow ?? {};
    if (tryInside) return tryInside;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error("The copy of the page did not open. Go on without trying it.");
}

/** What the frame made goes away with it. */
function ownCopy(picture: HTMLCanvasElement) {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, { width: picture.width, height: picture.height });
  canvas.getContext("2d")!.drawImage(picture, 0, 0);
  return canvas;
}
