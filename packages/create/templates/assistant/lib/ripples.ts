/** A stone in water, in dots. The middle is 0, 0. `components/ripples.tsx` draws it, and `lib/gather.ts` lets it fill the screen. */

/** The width and height of the drawing. */
export const side = 600;
export const stoneRadius = 44;

/** The outline of the stone, as a radius for each angle. */
export const outline = (angle: number) => 1 + 0.054 * Math.cos(angle * 2 + 0.6) + 0.019 * Math.sin(angle * 3 + 1.1);

/** How far every ring moves out in one breath. */
const travel = 12;

export const rings = Array.from({ length: 17 }, (_, ring) => {
  const radius = 74 + ring * 25;
  const count = Math.round((2 * Math.PI * radius) / 25);
  // The first ring has the shape of the stone. Farther out the water rounds it off.
  const shape = Math.max(0, 1 - ring / 11);
  return {
    /** The size of a dot. */
    size: 2.9 - ring * 0.08,
    /** How large the ring is when the breath is in, and how bright it is before and after. */
    open: 1 + travel / radius,
    dim: 0.44 - ring * 0.015,
    lit: 1 - ring * 0.025,
    dots: Array.from({ length: count }, (_, i) => {
      const angle = (i / count) * 2 * Math.PI + ring * 0.37;
      return { angle, radius: radius * (1 + (outline(angle) - 1) * shape) };
    }),
  };
});
