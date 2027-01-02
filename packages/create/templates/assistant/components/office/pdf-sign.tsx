"use client";

import { useEffect, useRef, useState } from "react";
import { useAssistant } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const wide = 480, high = 180, ink = "#1e3a8a";
type Line = { x: number; y: number }[];

/** A signature, drawn or typed. This browser keeps the last one for the next time, for each person who uses it. */
export function SignDialog({ onSign, onClose }: { onSign: (picture: File) => void; onClose: () => void }) {
  const { me } = useAssistant(), kept = `signature ${me.id}`;
  const [way, setWay] = useState("draw"), [name, setName] = useState(""), [lines, setLines] = useState<Line[]>(() => { try { return JSON.parse(localStorage.getItem(kept) ?? "[]") as Line[]; } catch { return []; } });
  const canvas = useRef<HTMLCanvasElement>(null), draws = useRef(false), isEmpty = way === "draw" ? !lines.length : !name.trim();
  useEffect(() => { if (canvas.current) paint(canvas.current, way === "draw" ? lines : name); }, [lines, name, way]);
  const at = (event: React.PointerEvent) => { const box = event.currentTarget.getBoundingClientRect(); return { x: Math.round((event.clientX - box.x) / box.width * wide), y: Math.round((event.clientY - box.y) / box.height * high) }; };
  const sign = async () => {
    if (way === "draw") try { localStorage.setItem(kept, JSON.stringify(lines)); } catch { /* It is only for the next time. */ }
    const picture = await cut(canvas.current!);
    if (picture) onSign(new File([picture], "signature.png", { type: "image/png" }));
  };
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="sm:max-w-lg">
      <DialogHeader><DialogTitle>Your signature</DialogTitle></DialogHeader>
      <Tabs value={way} onValueChange={value => setWay(String(value))}><TabsList><TabsTrigger value="draw">Draw</TabsTrigger><TabsTrigger value="type">Type</TabsTrigger></TabsList></Tabs>
      {way === "type" && <input autoFocus aria-label="Your name" placeholder="Your name" value={name} maxLength={60} onChange={event => setName(event.target.value)} className="h-9 rounded-md border bg-transparent px-3 outline-none focus:border-ring" />}
      <canvas ref={canvas} aria-label="Signature" className="w-full touch-none rounded-lg border bg-white" style={{ aspectRatio: `${wide} / ${high}`, cursor: way === "draw" ? "crosshair" : "default" }}
        onPointerDown={event => { if (way !== "draw") return; event.currentTarget.setPointerCapture(event.pointerId); draws.current = true; const from = at(event); setLines(before => [...before, [from]]); }}
        onPointerMove={event => { if (!draws.current) return; const to = at(event); setLines(before => [...before.slice(0, -1), [...before.at(-1)!, to]]); }}
        onPointerUp={() => { draws.current = false; }} onPointerCancel={() => { draws.current = false; }} />
      <DialogFooter>
        {way === "draw" && lines.length > 0 && <Button type="button" variant="ghost" className="sm:mr-auto" onClick={() => setLines([])}>Clear</Button>}
        <Button type="button" disabled={isEmpty} onClick={() => void sign()}>Add</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const sharp = 3;
function paint(canvas: HTMLCanvasElement, shown: Line[] | string) {
  canvas.width = wide * sharp;
  canvas.height = high * sharp;
  const context = canvas.getContext("2d")!;
  context.scale(sharp, sharp);
  context.strokeStyle = context.fillStyle = ink;
  if (typeof shown === "string") {
    const font = (size: number) => { context.font = `${size}px "Snell Roundhand", "Segoe Script", "Apple Chancery", "Brush Script MT", cursive`; };
    font(64);
    font(Math.min(64, 64 * (wide - 60) / Math.max(1, context.measureText(shown).width)));
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(shown, wide / 2, high / 2);
    return;
  }
  context.lineWidth = 2.6;
  context.lineCap = context.lineJoin = "round";
  for (const line of shown) {
    context.beginPath();
    context.moveTo(line[0]!.x, line[0]!.y);
    // Through the middle between two points, so the corners are round.
    line.slice(1).forEach((point, at) => { const before = line[at]!; context.quadraticCurveTo(before.x, before.y, (before.x + point.x) / 2, (before.y + point.y) / 2); });
    context.lineTo(line.at(-1)!.x, line.at(-1)!.y);
    context.stroke();
  }
}
/** Only the part with something on it. */
function cut(canvas: HTMLCanvasElement): Promise<Blob | null> {
  const { width, height } = canvas, { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
  let left = width, top = height, right = 0, bottom = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3]) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  if (right <= left || bottom <= top) return Promise.resolve(null);
  const edge = sharp * 2, small = Object.assign(document.createElement("canvas"), { width: right - left + edge * 2, height: bottom - top + edge * 2 });
  small.getContext("2d")!.drawImage(canvas, edge - left, edge - top);
  return new Promise(done => small.toBlob(done, "image/png"));
}
