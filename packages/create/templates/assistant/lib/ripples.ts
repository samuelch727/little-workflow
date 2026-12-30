/** A stone in water, in dots. The middle is 0, 0. `components/ripples.tsx` draws it, and `lib/gather.ts` lets it fill the screen. */

/** The width and height of the drawing. */
export const side = 600;
export const stoneRadius = 44;

/** The outline of the stone, as a radius for each angle. */
export const outline = (angle: number) => 1 + 0.054 * Math.cos(angle * 2 + 0.6) + 0.019 * Math.sin(angle * 3 + 1.1);

/** How far every ring moves out in one breath. */
const travel = 12;

/** One breath in milliseconds, in for 3 s and out for 4 s. The stone leads, and each ring follows a moment later. */
const pace = { whole: 7000, in: 3080, later: 130 };

/** How far the breath is in at a time, from 0 to 1. The stone is ring -1. */
function breathAt(ring: number, time: number) {
  const now = (time - ring * pace.later + pace.whole) % pace.whole;
  return (1 - Math.cos(Math.PI * (now < pace.in ? now / pace.in : (pace.whole - now) / (pace.whole - pace.in)))) / 2;
}

/** How large the stone is when the breath is in. */
const stoneOpen = 1.14;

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

/** How large and how bright a ring is at a time. */
export function ringAt(ring: number, time: number) {
  const { open, dim, lit } = rings[ring]!;
  const breath = breathAt(ring, time);
  return { scale: 1 + (open - 1) * breath, light: dim + (lit - dim) * breath };
}
export const stoneAt = (time: number) => 1 + (stoneOpen - 1) * breathAt(-1, time);
