import { ImageResponse } from "next/og";
import { createElement as draw } from "react";
import { partsOf } from "../../../lib/page-icons.ts";

/** A page's icon for a Home Screen. An iPad and an iPhone take no SVG for that. */
export async function GET(_request: Request, { params }: { params: Promise<{ icon: string }> }) {
  const parts = partsOf((await params).icon);
  if (!parts) return new Response(null, { status: 404 });
  const { background, path } = parts;
  // The device rounds the corners itself, and may cut off a tenth at each side.
  return new ImageResponse(draw("div", { style: { display: "flex", width: "100%", height: "100%", alignItems: "center", justifyContent: "center", background } },
    draw("svg", { width: 256, height: 256, viewBox: "0 0 24 24", fill: "none", stroke: "#ffffff", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" }, draw("path", { d: path }))),
  { width: 512, height: 512, headers: { "cache-control": "public, max-age=31536000, immutable" } });
}
