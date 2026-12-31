"use client";

import { defaultReactCatalog } from "@little-ui/components";
import { PageView } from "@little-ui/react/chat";
import { useId, useState } from "react";

/** A view of little-ui in a text. It has its numbers in it, and reads no data of the app. */
export function DrawingView({ source, onProblem }: { source: string; onProblem: (problem: string) => void }) {
  const id = useId();
  // A changed one takes the place of the one before, and keeps what the person has picked in it.
  const [page, setPage] = useState({ id, version: 1, source });
  if (page.source !== source) setPage({ id, version: page.version + 1, source });
  return <PageView page={page} catalog={defaultReactCatalog} className="interface" notice={false} onDiagnostic={({ severity, message }) => { if (severity === "error") onProblem(message); }} />;
}
