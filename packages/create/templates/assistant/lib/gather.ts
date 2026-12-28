import { outline, rings, side, stoneRadius } from "./ripples.ts";

/**
 * What a person sees after they sign in. The picture beside the form fills the screen, its dots fall into the stone,
 * and the stone grows until everything has the app's background. Then the app can fade in.
 */

/** How long it takes, in milliseconds. Change it here to make all of it slower or quicker. */
export const usual = 2600;

// When each part starts and how long it takes. The parts keep their share of the whole.
const grow = 800;
const fall = { start: 620, each: 24, spread: 140, takes: 560, farther: 16 };
const landed = fall.start + (rings.length - 1) * (fall.each + fall.farther) + fall.spread + fall.takes;
const open = { start: landed + 60, takes: 620 };
const end = open.start + open.takes;
const step = 1000 / 120;

const between = (from: number, to: number, part: number) => from + (to - from) * part;
const part = (time: number, start: number, takes: number) => Math.min(1, Math.max(0, (time - start) / takes));
const smooth = (x: number) => x < .5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2;
/** Moves back a little before it goes, the way a person does before a jump. */
const windUp = (x: number) => x * x * (2.1 * x - 1.1);

/** Resolves when the whole screen has the app's background. Someone who asked for less motion does not wait. */
export function gather(svg: SVGSVGElement, takes = usual): Promise<void> {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || document.hidden) return Promise.resolve();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return Promise.resolve();
  const draw = scene(svg, context);
  document.body.append(canvas);
  // The Back button can bring this page back as it was left.
  addEventListener("pagehide", () => canvas.remove(), { once: true });
  return new Promise(resolve => {
    let start: number | undefined;
    const frame = (now: number) => {
      start ??= now;
      if (draw((now - start) * end / takes)) requestAnimationFrame(frame);
      else resolve();
    };
    requestAnimationFrame(frame);
  });
}

/** Draws the picture at a time, which only goes forward. False when it is over. */
function scene(svg: SVGSVGElement, context: CanvasRenderingContext2D) {
  const { canvas } = context;
  const [width, height, sharp] = [innerWidth, innerHeight, Math.min(devicePixelRatio, 2)];
  canvas.width = width * sharp;
  canvas.height = height * sharp;
  Object.assign(canvas.style, { position: "fixed", inset: "0", zIndex: "100", width: "100%", height: "100%" });

  // It starts exactly as the picture stands, in the middle of a breath.
  const box = svg.getBoundingClientRect();
  const now = [...svg.children].map(child => {
    const { transform, opacity } = getComputedStyle(child);
    return { scale: transform === "none" ? 1 : new DOMMatrix(transform).a, light: Number(opacity) };
  });
  const corner = Math.hypot(width, height) / 2;
  const unit = { from: Math.max(box.width, box.height) / side, to: 0 };
  unit.to = Math.max(unit.from, corner / (rings.at(-1)!.dots[0]!.radius));
  const paper = colorOf(getComputedStyle(document.body).backgroundColor);

  const dots = rings.flatMap(({ size, open, lit, dots }, ring) => dots.map(({ angle, radius }) => ({
    angle, radius, size, open, lit, was: now[ring + 1]!, in: false,
    start: fall.start + ring * fall.each + Math.random() * fall.spread,
    takes: fall.takes + ring * fall.farther,
    turn: .22 + Math.random() * .2,
  })));

  // The stone is as large as everything in it. Its edge is a ring of springs, so it gives way where a dot lands.
  let mass = (stoneRadius * now[0]!.scale) ** 2;
  let radius = Math.sqrt(mass);
  const edge = Array.from({ length: 96 }, () => ({ out: 0, speed: 0 }));
  const near = (angle: number) => ((Math.round(angle / (2 * Math.PI) * edge.length) % edge.length) + edge.length) % edge.length;
  const edgeAt = (angle: number) => radius * outline(angle) + edge[near(angle)]!.out;

  const place = (dot: typeof dots[number], time: number) => {
    const rest = dot.radius * between(dot.was.scale, dot.open, smooth(part(time, 0, grow)));
    const done = part(time, dot.start, dot.takes);
    return { distance: between(rest, radius * .5, windUp(done)), angle: dot.angle + dot.turn * done ** 3, done };
  };

  function move(time: number) {
    for (const dot of dots) {
      if (dot.in || time < dot.start) continue;
      const { distance, angle, done } = place(dot, time);
      if (done < 1 && distance > edgeAt(angle)) continue;
      dot.in = true;
      mass += dot.size ** 2;
      const hit = near(angle);
      for (let i = -3; i <= 3; i++) edge[(hit + i + edge.length) % edge.length]!.speed += .16 * dot.size * (1 - Math.abs(i) / 4);
    }
    radius += (Math.sqrt(mass) - radius) * .09;
    const outs = edge.map(({ out }) => out);
    edge.forEach((spring, i) => {
      const sides = outs.at(i - 1)! + outs[(i + 1) % outs.length]! - 2 * spring.out;
      spring.speed = (spring.speed - spring.out * .012 + sides * .16) * .93;
      spring.out += spring.speed;
    });
  }

  let moved = 0;
  return (time: number) => {
    for (; moved + step <= time; moved += step) move(moved);
    const wide = smooth(part(time, 0, grow));
    const scale = between(unit.from, unit.to, wide);
    const [left, top] = [between(box.left, 0, wide), between(box.top, 0, wide)];
    const [right, bottom] = [between(box.right, width, wide), between(box.bottom, height, wide)];

    context.setTransform(sharp, 0, 0, sharp, 0, 0);
    context.clearRect(0, 0, width, height);
    context.save();
    context.beginPath();
    context.rect(left, top, right - left, bottom - top);
    context.clip();
    context.fillStyle = "#000";
    context.fillRect(0, 0, width, height);
    context.translate(between(box.left + box.width / 2, width / 2, wide), between(box.top + box.height / 2, height / 2, wide));
    context.scale(scale, scale);

    context.strokeStyle = "#fff";
    context.lineCap = "round";
    for (const dot of dots) {
      if (dot.in) continue;
      // A dot that moves fast leaves a short line.
      const [to, from] = [place(dot, time), place(dot, time - 11)];
      context.globalAlpha = between(between(dot.was.light, dot.lit, wide), 1, to.done);
      context.lineWidth = dot.size * 2;
      context.beginPath();
      context.moveTo(Math.cos(from.angle) * from.distance, Math.sin(from.angle) * from.distance);
      context.lineTo(Math.cos(to.angle) * to.distance + .01, Math.sin(to.angle) * to.distance);
      context.stroke();
    }

    const opened = part(time, open.start, open.takes);
    const large = radius * (corner * 1.12 / scale / radius) ** smooth(opened) * (1 - .06 * Math.sin(Math.PI * part(time, open.start - 160, 260)));
    context.globalAlpha = 1;
    context.fillStyle = `rgb(${paper.map(to => between(255, to, smooth(opened))).join()})`;
    context.beginPath();
    edge.forEach(({ out }, i) => {
      const angle = i / edge.length * 2 * Math.PI;
      const r = large * outline(angle) + out;
      context.lineTo(Math.cos(angle) * r, Math.sin(angle) * r);
    });
    context.fill();
    context.restore();
    return opened < 1;
  };
}

/** Red, green and blue of a color that the browser worked out. */
const colorOf = (css: string) => css.match(/[\d.]+/g)!.slice(0, 3).map(Number);
