"use client";

import { useEffect, useRef } from "react";
import { outline, ringAt, rings, side, stoneAt, stoneRadius } from "@/lib/ripples";
import { cn } from "@/lib/utils";

/** The picture on the sign-in pages: a stone in water, in dots, that breathes. Delete it or draw your own. */
export function Ripples({ className }: { className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => breathe(canvas.current!), []);
  return <div aria-hidden className={cn("relative bg-black", className)}>
    <canvas ref={canvas} className="ripples absolute inset-0 size-full" />
  </div>;
}

/**
 * Draws the picture until the function it gives back is called. The rings move so slowly that 30 pictures a second look
 * like 60, and one small canvas is little work also for a computer without a graphics card.
 */
function breathe(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return;
  const less = matchMedia("(prefers-reduced-motion: reduce)");
  let timer = 0;
  let frame = 0;
  const stop = () => { clearTimeout(timer); cancelAnimationFrame(frame); };
  const next = (now: number) => {
    // `lib/gather.ts` hides it while it draws the picture itself.
    if (!canvas.hidden) draw(context, less.matches ? undefined : now);
    if (!less.matches) timer = window.setTimeout(() => { frame = requestAnimationFrame(next); }, 1000 / 30 - 10);
  };
  const start = () => { stop(); next(performance.now()); };

  const size = new ResizeObserver(() => {
    const sharp = Math.min(devicePixelRatio, 2);
    canvas.width = canvas.clientWidth * sharp;
    canvas.height = canvas.clientHeight * sharp;
    start();
  });
  size.observe(canvas);
  less.addEventListener("change", start);
  canvas.animate({ opacity: [0, 1] }, { duration: 400, easing: "ease-out" });
  return () => { stop(); size.disconnect(); less.removeEventListener("change", start); };
}

/** Without a time, it is the picture for someone who asked for less motion. */
function draw(context: CanvasRenderingContext2D, time?: number) {
  const { width, height } = context.canvas;
  const unit = Math.max(width, height) / side;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, width, height);
  context.translate(width / 2, height / 2);
  context.fillStyle = "#fff";
  rings.forEach(({ size, dots }, ring) => {
    const { scale, light } = time === undefined ? { scale: 1, light: 1 - ring * .055 } : ringAt(ring, time);
    context.globalAlpha = light;
    for (const { angle, radius } of dots) {
      const [x, y] = [Math.cos(angle) * radius * scale * unit, Math.sin(angle) * radius * scale * unit];
      context.beginPath();
      context.arc(x, y, size * scale * unit, 0, 2 * Math.PI);
      context.fill();
    }
  });
  const large = stoneRadius * (time === undefined ? 1 : stoneAt(time)) * unit;
  context.globalAlpha = 1;
  context.beginPath();
  for (let i = 0; i < 72; i++) {
    const angle = i / 72 * 2 * Math.PI;
    context.lineTo(Math.cos(angle) * large * outline(angle), Math.sin(angle) * large * outline(angle));
  }
  context.fill();
}
