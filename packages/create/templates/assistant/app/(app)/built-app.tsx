"use client";

import { BlocksIcon, CheckIcon, ChevronRightIcon, PlugIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { addressOfApp, isWhole, sharingIcons, sharingWords, signsIn, SignInHere, useApp, ways } from "@/components/built-app";
import { Choices } from "@/components/choices";
import { showBeside, useBeside } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import type { Whole } from "@/lib/built-apps/apps";
import type { Sharing } from "@/lib/roles";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";
import { AppSignInForm } from "./app-sign-in-form";

// What the assistant puts into the conversation while it builds an app with the person, and when it needs them to sign in to one.

/** `current` while nobody went on to something else. */
type Props = { id: string; title: string; chat: string; current: boolean };

const card = "max-w-md overflow-hidden rounded-xl bg-card";
const waits = "shadow-[0_0_0_1.5px_var(--waiting-line)]";

const Settled = ({ label, children }: { label: string; children: string }) => <p className="flex max-w-md items-center gap-2 rounded-xl bg-card px-3.5 py-3 text-sm shadow-raised">
  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-muted"><CheckIcon className="size-3" /></span><span className="font-medium">{label}</span><span className="truncate text-muted-foreground">{children}</span>
</p>;
const Gone = ({ title }: { title: string }) => <p className="text-sm text-muted-foreground">{title} is not here any more.</p>;
const Loading = () => <Skeleton className="h-16 max-w-md rounded-xl" />;

/** Opens the app beside the conversation. */
export function AppCard({ id, title }: { id: string; title: string }) {
  const app = useApp(id), beside = useBeside(), open = beside?.kind === "app" && beside.id === id;
  if (app === null) return <Gone title={title} />;
  const on = app && isWhole(app) ? app.calls.filter(({ on }) => on).length : 0;
  return <Item className={cn("max-w-md cursor-pointer rounded-xl bg-card text-left transition-shadow duration-200 hover:bg-muted/50", open ? "shadow-[0_0_0_1.5px_color-mix(in_srgb,var(--assistant)_55%,transparent)]" : "shadow-raised")}
    render={<button type="button" aria-pressed={open} onClick={() => showBeside("app", id)} />}>
    <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant"><BlocksIcon className="size-4" /></ItemMedia>
    <ItemContent><ItemTitle>{app?.title ?? title}</ItemTitle><ItemDescription>{!app ? " " : app.sharing ? `On, for ${sharingWords(app).replace(/^(?:Only you|Everyone)$/u, word => word === "Everyone" ? "everyone" : "you")}` : isWhole(app) ? `Draft, ${on} of ${app.calls.length} calls` : "Draft"}</ItemDescription></ItemContent>
    <ItemActions><ChevronRightIcon className="size-4 text-muted-foreground" /></ItemActions>
  </Item>;
}

/** The assistant needs this person's sign-in. Once it has that, it goes on by itself. */
export function SignInCard({ id, title, chat, current, done = `signed in to ${title}` }: Props & { /** What the person did then. */ done?: string }) {
  const { assistant } = useAssistant();
  const { name } = useWho();
  const app = useApp(id), state = app?.state;
  // Only what happens while it stands here tells the assistant to go on. After a reload there is a button for that.
  const before = useRef<typeof state>(undefined);
  useEffect(() => {
    if (current && state === "on" && before.current && before.current !== "on") void assistant.did(chat, done);
    before.current = state;
  }, [state]);
  // Whoever builds it doesn't have to say what the window showed them. The assistant looks it up, and repairs it.
  const failed = app && isWhole(app) ? app.failed : undefined, failedBefore = useRef<number | undefined | null>(null);
  useEffect(() => {
    if (!app) return;
    if (current && failed && failedBefore.current !== null && failedBefore.current !== failed) void assistant.did(chat, `tried to sign in to ${title}, and it didn't work`);
    failedBefore.current = failed;
  }, [app, failed]);
  if (app === null) return <Gone title={title} />;
  if (!app) return <Loading />;
  const on = state === "on", typed = app.way === "password" || app.way === "key-each";
  return <div className={cn(card, on ? "shadow-raised" : waits)}>
    <Item className="rounded-none border-0">
      <ItemMedia className="size-8 rounded-lg bg-assistant-soft text-assistant">{on ? <CheckIcon className="size-4" /> : <PlugIcon className="size-4" />}</ItemMedia>
      <ItemContent><ItemTitle>{app.title}</ItemTitle><ItemDescription>{on ? "Connected" : state === "again" ? "Your sign-in has ended" : `${name} needs your sign-in`}</ItemDescription></ItemContent>
      {on ? current && <ItemActions><Button onClick={() => void assistant.did(chat, done)}>Go on</Button></ItemActions> : !typed && <ItemActions><SignInHere app={app} /></ItemActions>}
    </Item>
    {!on && typed && <div className="border-t p-3.5"><SignInHere app={app} /></div>}
  </div>;
}

/** How people sign in, as the assistant understood it. The person checks it and types the secrets here. Then they sign in themselves. */
export function AppForm({ id, title, chat, current }: Props) {
  const { assistant } = useAssistant();
  const app = useApp(id);
  const [saved, setSaved] = useState(false);
  if (app === null) return <Gone title={title} />;
  if (!app) return <Loading />;
  if (!isWhole(app)) return null;
  const { wanted, signIn, state } = app;
  // The newest form is the one that counts.
  if (wanted && current) return <div className={cn(card, waits)}><AppSignInForm app={app} onSaved={way => { if (signsIn(way)) setSaved(true); else void assistant.did(chat, `saved how people sign in to ${app.title}`); }} /></div>;
  return <div className="grid gap-3">
    <Settled label="Sign-in">{signIn ? ways[signIn.way].short : "Not saved"}</Settled>
    {signIn && signsIn(signIn) && current && (saved || state !== "on") && <SignInCard id={id} title={app.title} chat={chat} current={current} done={`saved how people sign in to ${app.title}, and signed in`} />}
  </div>;
}

/** Who has it. Only a person decides that. */
export function ShareApp({ id, title, chat, current }: Props) {
  const app = useApp(id);
  if (app === null) return <Gone title={title} />;
  if (!app) return <Loading />;
  if (!isWhole(app)) return null;
  if (app.sharing || !current) return <Settled label="Who">{app.sharing ? sharingWords(app) : "Only you"}</Settled>;
  return <Who app={app} chat={chat} />;
}

const choicesFor = ({ for: { team, people } }: Whole): { sharing: Sharing; label: string; who: string }[] => [
  { sharing: "me", label: "Only me", who: "You can share it later." },
  { sharing: "team", label: team, who: `${new Intl.ListFormat("en").format(people.length > 6 ? [...people.slice(0, 5), `${people.length - 5} more`] : people)}.` },
  { sharing: "all", label: "Everyone", who: "The whole company." },
];

/** Also beside the conversation. Without `chat` nobody waits for it. */
export function Who({ app, chat, onDone }: { app: Whole; chat?: string; onDone?: () => void }) {
  const { assistant } = useAssistant();
  const { busy, error, run } = useWork();
  const choices = choicesFor(app);
  const [to, setTo] = useState(Math.max(0, choices.findIndex(({ sharing }) => sharing === app.sharing)));
  return <form className={cn(chat && [card, waits])} onSubmit={event => { event.preventDefault(); void run(async () => {
    const { sharing, label } = choices[to]!;
    await send("PATCH", addressOfApp(app.id), { sharing });
    assistant.appsChanged();
    onDone?.();
    if (chat) void assistant.did(chat, `turned ${app.title} on, for ${sharing === "me" ? "themselves only" : sharing === "team" ? `everyone in ${label}` : "everyone"}`);
  }); }}>
    <div className={cn("grid gap-3", chat && "p-3.5")}>
      {chat && <p className="text-sm font-medium">Who can use {app.title}?</p>}
      <Choices label={`Who can use ${app.title}?`} choices={choices.map(({ sharing, ...each }) => { const Icon = sharingIcons[sharing]; return { ...each, icon: <Icon /> }; })} value={to} onChange={setTo} />
      <FieldError>{error}</FieldError>
    </div>
    <div className={cn("flex justify-end max-md:*:h-11 max-md:*:flex-1", chat ? "border-t bg-muted/40 px-2.5 py-2" : "pt-3")}><Button type="submit" disabled={busy}>{app.sharing ? "Save" : "Turn it on"}</Button></div>
  </form>;
}
