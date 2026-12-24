import { cn } from "@/lib/utils";

/** The outline of the stone, as a radius for each angle. */
const outline = (angle: number) => 1 + 0.034 * Math.cos(angle * 2 + 0.6) + 0.012 * Math.sin(angle * 3 + 1.1);
const rings = Array.from({ length: 17 }, (_, ring) => {
  const radius = 74 + ring * 25;
  const count = Math.round((2 * Math.PI * radius) / 25);
  // The first ring has the shape of the stone. Farther out the water rounds it off.
  const shape = Math.max(0, 1 - ring / 11);
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * 2 * Math.PI + ring * 0.37;
    const r = radius * (1 + (outline(angle) - 1) * shape * 1.6);
    return [Math.round(Math.cos(angle) * r * 10) / 10, Math.round(Math.sin(angle) * r * 10) / 10] as const;
  });
});
const stone = Array.from({ length: 72 }, (_, i) => {
  const angle = (i / 72) * 2 * Math.PI;
  const r = 44 * (1 + (outline(angle) - 1) * 1.6);
  return `${(Math.cos(angle) * r).toFixed(1)},${(Math.sin(angle) * r).toFixed(1)}`;
}).join(" ");

/** The picture on the sign-in pages: a stone in water, in dots. Delete it or draw your own. */
export function Ripples({ className }: { className?: string }) {
  return <div aria-hidden className={cn("overflow-hidden bg-black text-white", className)}>
    <svg viewBox="-300 -300 600 600" preserveAspectRatio="xMidYMid slice" className="ripples size-full" fill="currentColor">
      <polygon points={stone} />
      {rings.map((dots, ring) => <g key={ring} style={{ "--ring": ring } as React.CSSProperties}>
        {dots.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={2.6 - ring * 0.07} />)}
      </g>)}
    </svg>
  </div>;
}
