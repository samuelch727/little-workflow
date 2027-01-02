import { ImageResponse } from "next/og.js";
import { createElement as draw } from "react";
import { partsOf, type PageIcon } from "./page-icons.ts";

/** A page's icon as a PNG. An iPad and an iPhone take no SVG for that. */
export function iconPicture(icon: PageIcon, headers?: HeadersInit) {
  const { background, path } = partsOf(icon)!;
  // The device rounds the corners itself, and may cut off a tenth at each side.
  return new ImageResponse(draw("div", { style: { display: "flex", width: "100%", height: "100%", alignItems: "center", justifyContent: "center", background } },
    draw("svg", { width: 256, height: 256, viewBox: "0 0 24 24", fill: "none", stroke: "#ffffff", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" }, draw("path", { d: path }))),
  { width: 512, height: 512, ...headers && { headers } });
}

const addresses = new Map<PageIcon, Promise<string>>();
/** The same picture inside its own address. */
export function iconAddress(icon: PageIcon) {
  const address = addresses.get(icon) ?? iconPicture(icon).arrayBuffer().then(bytes => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);
  addresses.set(icon, address);
  address.catch(() => addresses.delete(icon));
  return address;
}
