import { CheckIcon, ChevronRightIcon, LockOpenIcon, PlugIcon, UserIcon, UsersIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { App, Offer, Offers } from "@/lib/apps";
import { assistant as pebble } from "@/lib/brand";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";
import { Choices, type Choice } from "./choices";

/** Who an app can be for: whether this person may connect one from the list for them, or one at any address. */
export type ForApp = Omit<Choice, "off"> & { owner: Owner; connect: boolean; any: boolean; listed: boolean };

const address = (id: string) => `/api/apps/${id}`;

/** Goes to the app's own sign-in page. That page sends the person back to where they are now. */
export async function signInTo(id: string, owner: Owner) {
  const { url } = await send<{ url: string }>("POST", `${address(id)}/sign-in`, { owner, from: window.location.pathname + window.location.search });
  window.location.assign(url);
  // The button stays busy until the other page is there.
  await new Promise(() => {});
}

const says = ({ state, signIn, by }: App) => ({
  on: signIn === "none" ? "No sign-in needed" : signIn === "person" ? "Your own sign-in" : by === "You" ? "You signed in for everyone" : "One sign-in for everyone",
  connect: signIn === "shared" ? "Sign in once, for everyone" : "Sign in to use it",
  again: "It has ended your sign-in",
  waiting: "An admin has to sign in first",
  off: "Not allowed any more",
})[state];

export function AppRow({ app, owner, onOpen }: { app: App; owner: Owner; onOpen: () => void }) {
  const { busy, error, run } = useWork();
  const { id, title, state } = app;
  return <li className="py-2">
    <div className="flex items-center gap-2">
      <button type="button" onClick={onOpen} className="-mx-2 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><PlugIcon className="size-4" /></span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate font-medium">{title}</span>
          <span className="truncate text-sm text-muted-foreground">{says(app)}</span>
        </span>
        {state === "on" && <span className="flex items-center gap-1 text-sm text-muted-foreground"><CheckIcon className="size-3.5" />Connected</span>}
        {state !== "connect" && state !== "again" && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
      </button>
      {(state === "connect" || state === "again") && <Button variant="outline" disabled={busy} onClick={() => void run(() => signInTo(id, owner))}>{state === "again" ? "Sign in again" : "Connect"}</Button>}
    </div>
    <FieldError className="pt-1">{error}</FieldError>
  </li>;
}

/** One app: signs in and out, and takes it out. `connect` says whether this person looks after it. */
export function LookAtApp({ app, owner, connect, onDone }: { app: App; owner: Owner; connect: boolean; onDone: () => void }) {
  const { id, title, state, signIn, fixed } = app;
  const [removing, setRemoving] = useState(false);
  const { busy, error, run } = useWork();
  const mine = signIn === "person" || signIn === "shared" && connect;
  return <>
    <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{says(app)}</DialogDescription></DialogHeader>
    {(state === "connect" || state === "again") && <SignIn id={id} title={title} owner={owner} onDone={onDone} />}
    <FieldError>{error}</FieldError>
    {(connect && !fixed || mine && state === "on") && <DialogFooter>
      {removing
        ? <><Button variant="ghost" autoFocus onClick={() => setRemoving(false)}>Keep it</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void run(async () => { await send("DELETE", address(id), { owner }); onDone(); })}>{owner.kind === "person" ? "Remove it" : "Remove for everyone"}</Button></>
        : <>{connect && !fixed && <Button variant="ghost" onClick={() => setRemoving(true)}>Remove</Button>}
            {mine && state === "on" && <Button variant="outline" disabled={busy} onClick={() => void run(async () => { await send("DELETE", `${address(id)}/sign-in`, { owner }); onDone(); })}>Sign out</Button>}</>}
    </DialogFooter>}
  </>;
}

/** Most apps have a sign-in page. Some take a key instead. */
function SignIn({ id, title, owner, problem, onDone }: { id: string; title: string; owner: Owner; problem?: string; onDone: () => void }) {
  const [key, setKey] = useState<string>();
  const { busy, error, run } = useWork();
  return <form className="grid gap-3" onSubmit={event => { event.preventDefault(); void run(async () => { await send("POST", `${address(id)}/sign-in`, { owner, key }); onDone(); }); }}>
    {key === undefined
      ? <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => void run(() => signInTo(id, owner))}>Sign in to {title}</Button>
          <Button type="button" variant="ghost" onClick={() => setKey("")}>Use a key</Button>
        </div>
      : <Field><FieldLabel htmlFor="app-key">Key</FieldLabel><div className="flex gap-2">
          <Input id="app-key" type="password" autoComplete="off" autoFocus required value={key} onChange={event => setKey(event.target.value)} />
          <Button type="submit" disabled={busy || !key.trim()}>Connect</Button>
        </div></Field>}
    <FieldError>{error ?? (key === undefined ? problem : undefined)}</FieldError>
  </form>;
}

type Picked = { title: string; signIn?: App["signIn"] } & ({ listed: string } | { address: string });

/** Chooses an app, then who gets it. An app of the list says itself who signs in. */
export function AddApp({ people, offers, onDone }: { people: ForApp[]; offers: Offers; onDone: () => void }) {
  const [app, setApp] = useState<Picked>();
  const [added, setAdded] = useState<{ id: string; owner: Owner; problem: string }>();
  const [url, setUrl] = useState("");
  const any = people.some(({ any }) => any);
  if (added) return <>
    <DialogHeader><DialogTitle>{app!.title} is added</DialogTitle><DialogDescription>Now sign in, so {pebble} can use it.</DialogDescription></DialogHeader>
    <SignIn {...added} title={app!.title} onDone={onDone} />
  </>;
  if (app) return <WhoGetsApp app={app} people={people} onBack={() => setApp(undefined)} onDone={onDone} onAdded={setAdded} />;
  return <>
    <DialogHeader><DialogTitle>Connect an app</DialogTitle><DialogDescription>{pebble} can then look things up and do things there.</DialogDescription></DialogHeader>
    {offers.listed.length > 0 && <div className="grid gap-2 sm:grid-cols-2">{offers.listed.map(offer => <Tile key={offer.name} offer={offer} onPick={() => setApp({ listed: offer.name, title: offer.title, signIn: offer.signIn })} />)}</div>}
    {any
      ? <form onSubmit={event => { event.preventDefault(); setApp({ address: url, title: titleOf(url) }); }}>
          <Field><FieldLabel htmlFor="app-address">{offers.listed.length ? "Or any MCP server" : "Address of its MCP server"}</FieldLabel><div className="flex gap-2">
            <Input id="app-address" type="url" required placeholder="https://mcp.example.com/mcp" value={url} onChange={event => setUrl(event.target.value)} />
            <Button type="submit" variant="outline" disabled={!URL.canParse(url)}>Next</Button>
          </div></Field>
        </form>
      : <p className="text-sm text-muted-foreground">Something else? Ask an admin to connect it.</p>}
  </>;
}

function Tile({ offer: { title, about }, onPick }: { offer: Offer; onPick: () => void }) {
  return <button type="button" onClick={onPick} className="flex items-center gap-3 rounded-xl bg-card p-3 text-left shadow-raised outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-sm font-medium text-muted-foreground">{title.charAt(0).toUpperCase()}</span>
    <span className="grid min-w-0"><span className="truncate font-medium">{title}</span>{about && <span className="line-clamp-2 text-sm text-muted-foreground">{about}</span>}</span>
  </button>;
}

/** "https://mcp.linear.app/mcp" is "Linear". */
function titleOf(url: string) {
  const parts = new URL(url).hostname.split(".").filter(part => !["mcp", "www", "api"].includes(part));
  const name = parts.length > 1 ? parts.at(-2)! : parts[0] ?? "";
  return name.replace(/^./u, first => first.toUpperCase());
}

const signIns: (Omit<Choice, "off"> & { signIn: App["signIn"] })[] = [
  { signIn: "person", label: "Each person signs in", who: "For mail, files and calendars.", icon: <UserIcon /> },
  { signIn: "shared", label: "One sign-in for all", who: "You sign in once. They all see what you can see there.", icon: <UsersIcon /> },
  { signIn: "none", label: "No sign-in", who: "The app is open to anyone.", icon: <LockOpenIcon /> },
];
const off = (listed: boolean, { connect, any, listed: fromList }: ForApp) => !connect ? "Only an admin can do this." : (listed ? fromList : any) ? undefined : listed ? "Not allowed here." : "Only for apps from the list.";

type WhoProps = { app: Picked; people: ForApp[]; onBack: () => void; onDone: () => void; onAdded: (added: { id: string; owner: Owner; problem: string }) => void };

function WhoGetsApp({ app, people, onBack, onDone, onAdded }: WhoProps) {
  const listed = "listed" in app;
  const choices = people.map(each => ({ ...each, off: off(listed, each) }));
  const [title, setTitle] = useState(app.title);
  const [to, setTo] = useState(choices.findIndex(({ off }) => !off));
  const [how, setHow] = useState(0);
  const { busy, error, run } = useWork();
  const { owner } = choices[to]!;
  // Alone, one sign-in and one for each are the same.
  const ways = owner.kind === "person" ? signIns.filter(({ signIn }) => signIn !== "shared") : signIns;
  const signIn = app.signIn ?? (ways[how] ?? ways[0]!).signIn;

  async function add() {
    const { id } = await send<{ id: string }>("POST", "/api/apps", listed ? { owner, listed: app.listed } : { owner, title, address: app.address, signIn });
    if (signIn === "none") return onDone();
    // It is added by now, so the next step stays with it. An app without a sign-in page says so, and takes a key.
    await signInTo(id, owner).catch((error: Error) => onAdded({ id, owner, problem: error.message }));
  }
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(add); }}>
    <DialogHeader><DialogTitle>Who can use {app.title}?</DialogTitle></DialogHeader>
    <FieldGroup>
      {!listed && <Field><FieldLabel htmlFor="app-title">Name</FieldLabel><Input id="app-title" required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></Field>}
      <Choices label={`Who can use ${app.title}?`} choices={choices} value={to} onChange={value => { setTo(value); setHow(0); }} />
      {!listed && <Group legend="Whose sign-in?"><Choices label="Whose sign-in?" choices={ways} value={how} onChange={setHow} /></Group>}
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="button" variant="ghost" onClick={onBack}>Back</Button><Button type="submit" disabled={busy || !title.trim()}>{signIn === "none" ? "Add it" : signIn === "person" && owner.kind !== "person" ? "Add it and sign in" : "Sign in"}</Button></DialogFooter>
  </form>;
}

const Group = ({ legend, children }: { legend: string; children: ReactNode }) => <FieldSet className="gap-2"><FieldLegend variant="label">{legend}</FieldLegend>{children}</FieldSet>;
