"use client";

import { Building2Icon, FileKeyIcon, FingerprintIcon, KeyRoundIcon, LockIcon, LockOpenIcon, LogInIcon, ShieldCheckIcon, SignatureIcon, UsersIcon, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { SignIn, Way } from "@/agents/assistant/built-apps";
import { useAssistant } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { assistant as pebble } from "@/lib/brand";
import type { Shown, Whole } from "@/lib/built-apps/apps";
import type { Sharing } from "@/lib/roles";
import { send, useWork } from "@/lib/send";

// What the conversation, the panel and the Apps page share about the apps that people built.

export const addressOfApp = (id: string) => `/api/built-apps/${encodeURIComponent(id)}`;
export const isWhole = (app: Shown | Whole): app is Whole => "url" in app;

/** What the window that came back from a sign-in page tells the others. */
export const channel = () => new BroadcastChannel("apps");

/** Counts up each time something may have happened to the apps, also in the window of a sign-in page. */
export function useAppsChanged() {
  const { assistant, state: { appsChanged } } = useAssistant();
  useEffect(() => {
    const others = channel(), again = () => assistant.appsChanged();
    others.onmessage = again;
    window.addEventListener("focus", again);
    return () => { others.close(); window.removeEventListener("focus", again); };
  }, [assistant]);
  return appsChanged;
}

/** An app, and again each time something happens to it. Null when this person can't use it. */
export function useApp(id: string) {
  const appsChanged = useAppsChanged();
  const [app, setApp] = useState<Shown | Whole | null>();
  const load = useCallback(async () => {
    const answer = await fetch(addressOfApp(id)).catch(() => undefined);
    // Without an answer it stays as it was.
    if (answer?.ok) setApp(await answer.json() as Shown | Whole);
    else if (answer?.status === 404) setApp(null);
  }, [id]);
  useEffect(() => void load(), [load, appsChanged]);
  return app;
}

export const ways: Record<Way, { label: string; who: string; icon: LucideIcon; short: string }> = {
  page: { label: "Your own sign-in page", who: `It calls ${pebble} back with a token.`, icon: LogInIcon, short: "Each person, on your page" },
  oauth: { label: "OAuth", who: "The standard way. Most big services have it.", icon: ShieldCheckIcon, short: "Each person, with OAuth" },
  password: { label: "Name and password", who: `${pebble} swaps them for a token and doesn't keep them.`, icon: FingerprintIcon, short: "Each person, name and password" },
  "key-each": { label: "A key for each person", who: "Everyone pastes their own once.", icon: FileKeyIcon, short: "Each person, their own key" },
  "key-all": { label: "One key for all", who: "You type it once. Everyone sees what it can see.", icon: KeyRoundIcon, short: "One key for all" },
  signed: { label: `${pebble} says who asks`, who: `Your API checks ${pebble}'s signature. Nobody signs in.`, icon: SignatureIcon, short: `${pebble} says who asks` },
  none: { label: "No sign-in", who: "The API is open.", icon: LockOpenIcon, short: "No sign-in" },
};
export const signsIn = ({ way }: { way?: Way }) => way === "page" || way === "oauth" || way === "password" || way === "key-each";

export const sharingWords = ({ sharing, team }: Pick<Shown, "sharing" | "team">) => ({ me: "Only you", team: team ?? "Your team", all: "Everyone" })[sharing ?? "me"];
export const sharingIcons: Record<Sharing, LucideIcon> = { me: LockIcon, team: UsersIcon, all: Building2Icon };

/** Opened by a click, or the browser refuses it. Not in an app on the home screen, which has one window only. */
export const openWindow = () => {
  if (matchMedia("(display-mode: standalone)").matches) return null;
  const opened = window.open("about:blank", "_blank", "popup,width=520,height=720");
  // The other page needs no way back into this one.
  if (opened) opened.opener = null;
  return opened;
};

export const comesBackTo = "after-sign-in";

/** Goes to the app's own sign-in page, in a window of its own. Where there is none, this one goes there and comes back. */
export async function signInOnPage(id: string, opened: Window | null) {
  try {
    const { url } = await send<{ url: string }>("POST", `${addressOfApp(id)}/sign-in`);
    if (opened && !opened.closed) { opened.location.replace(url); return; }
    sessionStorage.setItem(comesBackTo, window.location.pathname + window.location.search);
    window.location.assign(url);
  } catch (error) {
    opened?.close();
    throw error;
  }
}

/** What a person does to sign in: a button for the app's page, or a field for what it takes. */
export function SignInHere({ app: { id, title, way, find, state }, onDone }: { app: Shown; onDone?: () => void }) {
  const { assistant } = useAssistant();
  const { busy, error, run } = useWork();
  const words = state === "again" ? "Sign in again" : "Sign in";
  if (way === "page" || way === "oauth") return <div className="grid justify-items-start gap-1.5">
    <Button disabled={busy} className="max-md:h-11" onClick={() => { const opened = openWindow(); void run(() => signInOnPage(id, opened)); }}>{words}</Button>
    <FieldError>{error}</FieldError>
  </div>;
  const box = "h-10 text-base md:h-9 md:text-sm";
  return <form className="grid gap-3" onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget, typed = Object.fromEntries(new FormData(form));
    void run(async () => { await send("POST", `${addressOfApp(id)}/sign-in`, typed); form.reset(); assistant.appsChanged(); onDone?.(); });
  }}>
    {way === "key-each" ? <Field className="gap-1.5">
      <FieldLabel htmlFor={`${id}-key`}>Your key for {title}</FieldLabel>
      <Input id={`${id}-key`} name="key" type="password" required autoComplete="off" placeholder="Paste it here" className={box} />
      {find && <FieldDescription>{find}</FieldDescription>}
    </Field> : <>
      <Field className="gap-1.5"><FieldLabel htmlFor={`${id}-name`}>Your name in {title}</FieldLabel><Input id={`${id}-name`} name="name" required autoComplete="off" className={box} /></Field>
      <Field className="gap-1.5"><FieldLabel htmlFor={`${id}-password`}>Password</FieldLabel><Input id={`${id}-password`} name="password" type="password" required autoComplete="off" className={box} /><FieldDescription>{pebble} doesn't keep it.</FieldDescription></Field>
    </>}
    <FieldError>{error}</FieldError>
    <Button type="submit" disabled={busy} className="justify-self-end max-md:h-11 max-md:w-full">{way === "key-each" ? "Save" : words}</Button>
  </form>;
}
