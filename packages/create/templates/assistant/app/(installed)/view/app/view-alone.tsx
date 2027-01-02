"use client";

import { GenerativeView, useGenerativeChat } from "@little-ui/react/chat";
import { useEffect, useRef, useState } from "react";
import { isScene } from "@/components/scene";
import type { GivenView, ViewSays } from "@/lib/given-view";
import { interfaces } from "@/lib/interfaces";
import { cn } from "@/lib/utils";

declare global {
  interface Window { /** The app calls it, again for each new piece while the assistant still writes. */ showView?: (given: GivenView) => void; ReactNativeWebView?: { postMessage(text: string): void } }
}
const tell = (said: ViewSays) => window.ReactNativeWebView?.postMessage(JSON.stringify(said));

export function ViewAlone() {
  const [given, setGiven] = useState<GivenView>();
  useEffect(() => {
    window.showView = setGiven;
    tell({ ready: true });
    return () => { delete window.showView; };
  }, []);
  return given ? <View {...given} /> : null;
}

function View({ message, stone, writing }: GivenView) {
  const ui = useGenerativeChat({ messages: [message], status: writing ? "streaming" : "ready", sendMessage: ({ text }) => tell({ say: text }) }, interfaces);
  const box = useRef<HTMLDivElement>(null);
  const [shown] = ui.interfaces.values(), scene = isScene(shown?.source);
  useEffect(() => {
    const watcher = new ResizeObserver(() => { if (box.current?.offsetHeight) tell({ height: box.current.offsetHeight }); });
    watcher.observe(box.current!);
    return () => watcher.disconnect();
  }, []);
  return <div ref={box} data-stone={stone} className="bg-card">
    <GenerativeView ui={ui} message={message} part={message.parts[0]!} className={cn("interface", scene ? "scene" : "p-4")} />
  </div>;
}
