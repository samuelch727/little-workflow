"use client";

import { useEffect } from "react";

/** An empty page, for the frame in which the assistant tries things. It holds nothing of a person: the app says what to open here. See `components/trying/try.ts`. */
export default function Try() {
  useEffect(() => { void import("@/components/trying/inside").then(({ tryInside }) => { window.tryInside = tryInside; }); }, []);
  return null;
}
