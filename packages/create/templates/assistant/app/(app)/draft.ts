"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

/** What is in the message box. A link such as "Ask Pebble to change it" can start the message. */
export function useDraft() {
  const params = useSearchParams();
  const say = params.get("say") ?? "";
  const path = usePathname();
  const router = useRouter();
  const [draft, setDraft] = useState(say);
  useEffect(() => {
    if (!say) return;
    setDraft(say);
    const others = new URLSearchParams(params);
    others.delete("say");
    router.replace(others.size ? `${path}?${others}` : path);
  }, [say, params, path, router]);
  return [draft, setDraft] as const;
}
