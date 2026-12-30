"use client";

import { frameSpec, mapSpec } from "@little-ui/catalog";
import { frameComponent } from "@little-ui/components/frame";
import { defineComponent } from "@little-ui/react";
import { BoxIcon, MapIcon, type LucideIcon } from "lucide-react";
import { useInBrowser } from "@/hooks/use-in-browser";

const { component: Frame } = frameComponent({ url: "/frame" });

/** A game or a 3D scene, in the locked frame of `app/frame/route.ts`. It is as high as the assistant says, or as its place when that has the class `scene`. */
export const frame = defineComponent(frameSpec, props => <Frame {...props} height={`var(--scene-height, ${props.height}px)`} />);

const still = (Icon: LucideIcon) => ({ height }: { height: number }) =>
  <div className="grid place-items-center rounded-xl bg-assistant-soft text-assistant" style={{ height }}><Icon className="size-20" strokeWidth={1.25} /></div>;

/** What stands for a game and for a map in a small picture of a page. */
export const stills = [defineComponent(frameSpec, still(BoxIcon)), defineComponent(mapSpec, still(MapIcon))];

/** Whether an interface is one game or 3D scene and nothing else, also while it is written. Then it fills the place it is in, without a margin. */
export function isScene(source = "") {
  const [frame, after] = source.trim().split("</Frame>");
  return /^<Frame\s/u.test(frame!) && !after;
}

/** Whether the app offers the full screen for an interface. A game has its own button for that, except on an iPhone. */
export const useFills = (source?: string) => useInBrowser() && !(isScene(source) && document.fullscreenEnabled);
