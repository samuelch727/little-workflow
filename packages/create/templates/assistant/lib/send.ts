import { useState } from "react";

/** Better Auth's own answers, in this app's words. */
const words: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "The email or the password is wrong.",
  INVALID_PASSWORD: "The current password is wrong.",
  INVALID_TOKEN: "This link was used or has ended. Ask for a new one.",
};

/** Calls one of this app's routes from the page. When the route refuses, the error has the sentence to show. */
export async function send<Answer>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body: object = {}, more?: RequestInit): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(path, { method, headers: { "content-type": "application/json" }, ...method !== "GET" && { body: JSON.stringify(body) }, ...more });
  } catch {
    throw new Error("The app did not answer. Check your connection and try again.");
  }
  const answer = await response.json().catch(() => null) as { code?: string; message?: string } | null;
  if (!response.ok) throw new Error(words[answer?.code ?? ""] ?? answer?.message ?? "Something went wrong. Try again.");
  return answer as Answer;
}

/** Tells LittleDB what the person did after a reply, so its reviewer learns from it. That is never worth an error on the page. */
export function logAction(action: string, reply: string, chat: string) {
  void send("POST", "/api/feedback", { action, messageId: reply, sessionId: chat }).catch(() => {});
}

/** The other windows of this browser hear here that somebody signed out. The phone app has one window. */
const leaving = typeof window === "undefined" || typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("sign-out");
if (leaving) leaving.onmessage = () => window.location.reload();

/** Signs out on this device and loads the app anew in all its windows, so nothing of the person stays in a page. */
export async function signOut(to = "/sign-in") {
  await send("POST", "/api/auth/sign-out");
  leaving?.postMessage(null);
  window.location.assign(to);
}

/** Runs one piece of work at a time. While it runs `busy` is true, and `error` keeps what went wrong. */
export function useWork() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (problem) {
      setError((problem as Error).message);
    }
    setBusy(false);
  }
  return { busy, error, run };
}
