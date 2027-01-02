"use client";

import { ShareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { PageMark } from "@/components/install";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import { isApple } from "@/lib/device";
import { partsOf, type PageIcon } from "@/lib/page-icons";
import { appPath, inNativeApp } from "@/lib/places";

/** In milliseconds. The app is there long before, when this device has it. */
const patience = 2500;
/** In points, here and in the picture that iOS shows before this page is there. */
const size = 96;

/** `display-mode` is "browser" on iOS even from the Home Screen, unless the page has a manifest. So the page asks iOS itself, before anything of it is seen. */
const fromHomeScreen = `if (navigator.standalone) document.documentElement.dataset.home = "";`;

/** iOS would show white until this page is there. It keeps this picture when the person adds the page, and only takes one that is exactly as large as the screen. */
function giveLaunchPicture(icon: PageIcon) {
  const { background, path } = partsOf(icon)!, { width, height } = window.screen, [short, long] = [Math.min(width, height), Math.max(width, height)];
  const links = ([["portrait", short, long], ["landscape", long, short]] as const).map(([orientation, width, height]) => {
    const canvas = document.createElement("canvas"), pen = canvas.getContext("2d")!, dots = window.devicePixelRatio;
    Object.assign(canvas, { width: width * dots, height: height * dots });
    pen.fillStyle = background;
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.scale(dots, dots);
    pen.translate((width - size) / 2, (height - size) / 2);
    pen.scale(size / 24, size / 24);
    Object.assign(pen, { strokeStyle: "#ffffff", lineWidth: 1.75, lineCap: "round", lineJoin: "round" });
    pen.stroke(new Path2D(path));
    return Object.assign(document.createElement("link"), { rel: "apple-touch-startup-image", media: `(orientation: ${orientation})`, href: canvas.toDataURL() });
  });
  document.head.append(...links);
  return () => { for (const link of links) link.remove(); };
}

export function HomeIcon({ id, title, icon }: { id: string; title: string; icon: PageIcon }) {
  const { background, path } = partsOf(icon)!;
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!isApple()) return window.location.replace(`/pages/${id}`);
    if (!("home" in document.documentElement.dataset)) return giveLaunchPicture(icon);
    let wait: ReturnType<typeof setTimeout> | undefined;
    // This page stays behind the app, so a later press on the icon only brings it back into sight.
    const open = () => {
      clearTimeout(wait);
      setLate(false);
      if (document.visibilityState === "hidden") return;
      window.location.href = inNativeApp(id);
      wait = setTimeout(() => setLate(true), patience);
    };
    open();
    document.addEventListener("visibilitychange", open);
    return () => { clearTimeout(wait); document.removeEventListener("visibilitychange", open); };
  }, [id, icon]);
  return <>
    <script dangerouslySetInnerHTML={{ __html: fromHomeScreen }} />
    {/* From the Home Screen, iOS draws the page only down to a little above the lower edge of the screen, and below it the color of the document.
        `h-screen` is the whole screen, so the drawing stays where it was in the launch picture. What a person reads stands at `bottom-0`. */}
    <style>{`[data-home], [data-home] body { background: ${background}; }`}</style>
    <main className="fixed inset-x-0 top-0 hidden h-screen place-items-center text-white [[data-home]_&]:grid">
      <svg viewBox="0 0 24 24" width={size} height={size} role="img" aria-label={`Opening ${title}`} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
      {late && <div className="fixed inset-x-0 bottom-0 mx-auto grid max-w-sm gap-3 p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center animate-in fade-in">
        <p>{name}'s app did not open. Is it on this device?</p>
        <Button size="lg" className="h-12 bg-white text-base text-black hover:bg-white/90" nativeButton={false} render={<a href={inNativeApp(id)} />}>Try again</Button>
        <Button size="lg" variant="ghost" className="h-12 text-base text-white hover:bg-white/15 hover:text-white" nativeButton={false} render={<a href={appPath(id)} />}>Open it without the app</Button>
      </div>}
    </main>
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col items-center justify-center gap-6 p-6 text-center [[data-home]_&]:hidden">
      <PageMark icon={icon} className="size-24" />
      <div className="grid gap-3">
        <h1 className="text-2xl font-semibold text-balance">{title}</h1>
        <p className="text-lg text-pretty">Press Share <ShareIcon className="inline size-5 align-text-bottom" aria-hidden />, then "Add to Home Screen". It can be under "View More".</p>
        <p className="text-muted-foreground text-pretty">Then this icon is on your Home Screen and opens the page in {name}.</p>
      </div>
    </main>
  </>;
}
