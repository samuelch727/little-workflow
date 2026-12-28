import type { CSSProperties } from "react";
import { outline, rings, side, stoneRadius } from "@/lib/ripples";
import { cn } from "@/lib/utils";

const at = (angle: number, radius: number) => [Math.cos(angle) * radius, Math.sin(angle) * radius].map(n => Math.round(n * 10) / 10) as [number, number];
const stone = Array.from({ length: 72 }, (_, i) => {
  const angle = (i / 72) * 2 * Math.PI;
  return at(angle, stoneRadius * outline(angle)).join();
}).join(" ");
const breath = (ring: number, open: number, dim: number, lit: number) => ({ "--ring": ring, "--open": open.toFixed(3), "--dim": dim.toFixed(3), "--lit": lit.toFixed(3) }) as CSSProperties;

/** The picture on the sign-in pages: a stone in water, in dots, that breathes. Delete it or draw your own. */
export function Ripples({ className }: { className?: string }) {
  return <div aria-hidden className={cn("overflow-hidden bg-black text-white", className)}>
    <svg viewBox={`${-side / 2} ${-side / 2} ${side} ${side}`} preserveAspectRatio="xMidYMid slice" className="ripples size-full" fill="currentColor">
      <polygon points={stone} style={breath(-1, 1.14, 1, 1)} />
      {rings.map(({ size, open, dim, lit, dots }, ring) => <g key={ring} style={breath(ring, open, dim, lit)}>
        {dots.map(({ angle, radius }, i) => {
          const [x, y] = at(angle, radius);
          return <circle key={i} cx={x} cy={y} r={size.toFixed(2)} />;
        })}
      </g>)}
    </svg>
  </div>;
}
