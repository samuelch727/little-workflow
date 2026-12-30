"use client";

import { useState } from "react";
import type { Document } from "@/lib/documents";
import { cn } from "@/lib/utils";

/** A picture as large as its place. A click shows it in its own size, and another one makes it fit again. */
export function PictureView({ document: { id, title, version: newest }, version = newest }: { document: Document; version?: number }) {
  const [whole, setWhole] = useState(true);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [gone, setGone] = useState(false);
  const measure = ({ naturalWidth: width, naturalHeight: height }: HTMLImageElement) => setSize({ width, height });
  if (gone) return <p className="p-6 text-muted-foreground">This picture could not be loaded.</p>;
  return <div className="flex min-h-0 flex-1 flex-col bg-muted/40">
    <div className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
      <button type="button" aria-label={whole ? "Show it in its own size" : "Make it fit"} onClick={() => setWhole(!whole)} className={cn("flex outline-none focus-visible:ring-3 focus-visible:ring-ring/50", whole ? "size-full cursor-zoom-in items-center justify-center" : "min-h-full min-w-full cursor-zoom-out")}>
        {/* It can be here before React is, and then nobody hears that it loaded. */}
        <img ref={image => { if (image?.complete && image.naturalWidth && !size) measure(image); }} src={`/api/documents/${id}/file?version=${version}`} alt={title} onLoad={({ currentTarget }) => measure(currentTarget)} onError={() => setGone(true)}
          className={cn("m-auto rounded-lg shadow-raised transition-opacity duration-200", !size && "opacity-0", whole ? "max-h-full max-w-full object-contain" : "max-w-none")} />
      </button>
    </div>
    {size && <p className="shrink-0 border-t bg-background px-4 py-1.5 text-center text-xs text-muted-foreground">{size.width} × {size.height}</p>}
  </div>;
}
