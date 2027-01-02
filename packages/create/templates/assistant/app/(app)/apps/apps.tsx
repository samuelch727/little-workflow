"use client";

import { CheckIcon, ChevronRightIcon, LockOpenIcon, PencilIcon, PlusIcon, UserIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { AppInitial } from "@/components/app-tags";
import { useAssistant } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { Choices, type Choice } from "@/components/choices";
import { Learned, PartList, partsOf, peopleOf, sameOwner, YesOrNo, type For } from "@/components/parts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { AppNote } from "@/lib/app-notes";
import type { App, AppPart, Apps, BuiltApps, Offer, Offers } from "@/lib/apps";
import { assistant as pebble } from "@/lib/brand";
import type { Owner } from "@/lib/memory-access";
import { send, useWork } from "@/lib/send";
import { titled } from "@/lib/tags";
import { AddMenu, BesideApps, BuildOne, BuiltRow, InsideNetwork, Wanted } from "./built";

/** Who an app can be for: whether this person may connect one from the list for them, or one at any address. */
type ForApp = For<AppPart> & { any: boolean; listed: boolean };
/** What is open: an app, or the way to a new one, which can begin with one of the list. */
type Open = { app: App; part: AppPart } | { add?: Offer };

type PageProps = { apps: Apps; /** What people here built. */ built: BuiltApps; /** Whether LittleDB says what is connected. */ on: boolean; /** The app whose sign-in went wrong just now. */ failed?: string };

/** What the assistant can look things up in. */
export function AppsPage({ apps, built, on: connects, failed }: PageProps) {
  const { offers } = apps;
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // Stays when the dialog closes, so its words are there until it has faded out.
  const [on, setOn] = useState<Open>();
  const show = (next: Open) => { setOn(next); setOpen(true); };
  const done = () => { setOpen(false); router.refresh(); };

  // Where an app can be connected, from the list or at any address.
  const people = peopleOf(apps).map((each): ForApp => {
    const { connect, owner } = each.part;
    const mode = !connect ? "off" : owner.kind === "person" ? offers.mine : offers.others;
    return { ...each, any: mode === "any", listed: mode !== "off" && offers.listed.length > 0 };
  });
  const canAdd = people.some(({ any, listed }) => any || listed);
  const all = partsOf(apps).flatMap(({ apps }) => apps);
  const broken = failed && all.find(({ id }) => id === failed);
  // What it learned about an app, for who may say yes to it. It opens with the app.
  const learned = people.flatMap(({ part, label }) => part.change ? part.learned.flatMap(each => {
    const its = [part, ...partsOf(apps)].find(({ apps }) => apps.some(({ server }) => server === each.server));
    return its ? [{ ...each, owner: part.owner, who: label, part: its, app: its.apps.find(({ server }) => server === each.server)! }] : [];
  }) : []);
  const { builds, inside } = built, builtBy = { person: built.yours, team: built.team, company: built.company, assistant: [] };
  const none = all.length + built.yours.length + built.team.length + built.company.length === 0;

  return <BesideApps>
    <PageHeader title="Apps" actions={canAdd && builds ? <AddMenu onConnect={() => show({})} /> : canAdd ? <Button onClick={() => show({})}><PlusIcon data-icon="inline-start" />Connect an app</Button> : builds && <BuildOne />} />
    {inside.wanted.map(each => <Wanted key={each.host} {...each} />)}
    {broken && <p role="alert" className="border-b bg-destructive/5 px-4 py-2.5 text-center text-sm text-destructive">Signing in to {broken.title} didn't work. Try again.</p>}
    {none && !connects && !builds ? <NotOn /> : none
       ? <Nothing offers={canAdd ? offers.listed : []} canAdd={canAdd} builds={builds} onPick={add => show({ add })} />
       : <PartList parts={apps} page="/apps" rows={part => [
           ...part.apps.map(app => <AppRow key={app.id} app={app} owner={part.owner} onOpen={() => show({ app, part })} />),
           ...builtBy[part.owner.kind].map(app => <BuiltRow key={`built-${app.id}`} app={app} />),
         ]}>
           {learned.map(({ app, part, ...each }) => <Learned key={each.id} {...each} about={app.title} onRead={() => show({ app, part })} onDone={done} />)}
         </PartList>}
    {inside.allowed.length > 0 && <InsideNetwork addresses={inside.allowed} />}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      {on && ("app" in on
        ? <LookAtApp key={on.app.id} app={on.app} owner={on.part.owner} connect={on.part.connect} people={people} team={apps.shown} onDone={done} />
        : <AddApp key={on.add?.name ?? "new"} first={on.add} people={people} offers={offers} onDone={done} />)}
    </DialogContent></Dialog>
  </BesideApps>;
}

/** Some to begin with, where the project has a list. */
function Nothing({ offers, canAdd, builds, onPick }: { offers: Offer[]; canAdd: boolean; builds: boolean; onPick: (offer: Offer) => void }) {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark presence="idle" className="size-20" /></EmptyMedia>
      <EmptyTitle className="text-2xl">No apps yet</EmptyTitle>
      <EmptyDescription className="text-base">{canAdd
        ? `Connect one, such as your calendar${builds ? ", or build one from your own API" : ""}. ${pebble} then looks things up and does things there.`
        : builds ? `Build one from your own API. ${pebble} then looks things up and does things there.`
        : `Ask an admin to connect one, such as your calendar. ${pebble} can then look things up and do things there.`}</EmptyDescription>
    </EmptyHeader>
    {offers.length > 0 && <EmptyContent>{offers.slice(0, 3).map(offer => <Tile key={offer.name} offer={offer} onPick={() => onPick(offer)} />)}</EmptyContent>}
  </Empty>;
}

/** Only a developer sees this, before the assistant is in LittleDB, or while the app's key has no Memory permission. */
function NotOn() {
  const { place } = useAssistant();
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">Apps are not on yet</EmptyTitle>
      <EmptyDescription className="text-base">{place.kind === "deployed"
        ? "This app's key can't open them. Turn on Memory for it in LittleDB. The README has the steps."
        : `You can connect apps here once ${pebble} runs in LittleDB. The README says how.`}</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}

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

function AppRow({ app, owner, onOpen }: { app: App; owner: Owner; onOpen: () => void }) {
  const { busy, error, run } = useWork();
  const { id, title, state } = app;
  return <li className="py-2">
    <div className="flex items-center gap-2">
      <button type="button" onClick={onOpen} className="-mx-2 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-left outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <AppInitial of={title} />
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

type LookProps = { app: App; owner: Owner; connect: boolean; people: ForApp[]; /** The team that is shown. */ team: string; onDone: () => void };

/** One app: what people use it for, signs in and out, and takes it out. `connect` says whether this person looks after it. */
function LookAtApp({ app, owner, connect, people, team, onDone }: LookProps) {
  const { id, title, state, signIn, fixed } = app;
  const [removing, setRemoving] = useState(false);
  const [notes, setNotes] = useState<AppNote[]>();
  /** The note that is being written, or one to begin with. */
  const [writing, setWriting] = useState<{ note?: AppNote }>();
  const { busy, error, run } = useWork();
  const mine = signIn === "person" || signIn === "shared" && connect;
  const load = async () => {
    const { notes } = await send<{ notes: AppNote[] }>("GET", `${address(id)}/notes?${new URLSearchParams({ ...owner, team })}`);
    setNotes(notes);
    setWriting(undefined);
  };
  // Only what a person opens is loaded. `run` keeps the sentence when that goes wrong.
  useEffect(() => { void run(load); }, [id]);
  // Everyone whose chats can have it, and who has no note of their own yet.
  const more = people.filter(({ part }) => part.change && (owner.kind === "company" || part.owner.kind === "person" || sameOwner(part.owner, owner))
    && !notes?.some(note => !note.waiting && sameOwner(note.owner, part.owner)));
  if (writing) return <WriteNote app={app} owner={owner} note={writing.note} people={writing.note ? people.filter(({ part }) => sameOwner(part.owner, writing.note!.owner)) : more} onBack={() => setWriting(undefined)} onDone={load} />;
  return <>
    <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{says(app)}</DialogDescription></DialogHeader>
    {(state === "connect" || state === "again") && <SignIn id={id} title={title} owner={owner} onDone={onDone} />}
    {notes ? (notes.length > 0 || more.length > 0) && <section className="grid gap-3">
      <h3 className="text-sm text-muted-foreground">What it's used for</h3>
      {notes.map(note => <Note key={note.id} note={note} who={people.find(({ part }) => sameOwner(part.owner, note.owner))?.label ?? ""} onChange={() => setWriting({ note })} onDone={() => void run(load)} />)}
      {more.length > 0 && <Button variant="outline" className="justify-self-start" onClick={() => setWriting({})}><PlusIcon data-icon="inline-start" />{notes.length ? "Add a note" : "Say what you use it for"}</Button>}
    </section> : !error && <div role="status" aria-label="Loading" className="grid gap-3"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-4 w-full" /></div>}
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

function Note({ note, who, onChange, onDone }: { note: AppNote; who: string; onChange: () => void; onDone: () => void }) {
  const { busy, error, run } = useWork();
  const { id, owner, text, hidden, by, waiting, change } = note;
  return <article className="grid gap-2 rounded-xl bg-muted/60 p-3">
    <div className="flex items-start gap-2">
      <div className="grid min-w-0 flex-1 gap-1">
        <h4 className="text-sm text-muted-foreground">{waiting ? `${pebble} learned this. For: ${who}` : by ? `${who} · ${by}` : who}</h4>
        {text && <p className="whitespace-pre-wrap break-words">{text}</p>}
        {hidden.length > 0 && <p className="text-sm text-muted-foreground">{pebble} can't: {hidden.map(wordsOf).join(", ")}</p>}
      </div>
      {change && !waiting && <Button variant="ghost" size="icon" aria-label={`Change the note for ${who}`} onClick={onChange}><PencilIcon /></Button>}
    </div>
    {waiting && change && <div className="flex flex-wrap gap-2"><YesOrNo id={id} owner={owner} busy={busy} run={run} onDone={onDone} /></div>}
    <FieldError>{error}</FieldError>
  </article>;
}

/** "find_leave" is "Find leave". */
const wordsOf = (call: string) => titled(call.replace(/(?<=[a-z\d])(?=[A-Z])/gu, "-").toLowerCase().replaceAll("_", "-"));

type WriteProps = { app: App; owner: Owner; note?: AppNote; /** Who it can be for. */ people: ForApp[]; onBack: () => void; onDone: () => Promise<void> };

/** Says what somebody uses an app for, and what the assistant can't do there. */
function WriteNote({ app, owner, note, people, onBack, onDone }: WriteProps) {
  const { id, title, state } = app;
  const [text, setText] = useState(note?.text ?? "");
  const [hidden, setHidden] = useState(note?.hidden ?? []);
  // An admin says it for everyone who has the app, and others for themselves.
  const [to, setTo] = useState(Math.max(0, people.findIndex(({ part }) => sameOwner(part.owner, owner))));
  const [calls, setCalls] = useState<string[]>();
  const { busy, error, run } = useWork();
  const whose = people[to]!.part.owner;
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(async () => { await send("POST", `${address(id)}/notes`, { owner, for: whose, text, hidden, note: note?.id }); await onDone(); }); }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
    <FieldGroup>
      <Use value={text} onChange={setText} />
      {people.length > 1 && <Group legend="Who is this for?"><Choices label="Who is this for?" choices={people} value={to} onChange={setTo} /></Group>}
      {state === "on" && <Group legend={`What can ${pebble} do there?`}>
        {calls
          ? <ul className="max-h-56 divide-y overflow-y-auto rounded-lg border">{[...new Set([...calls, ...hidden])].map(call => <li key={call}><label className="flex items-center gap-3 px-3 py-2.5 text-sm">
              <span className="min-w-0 flex-1 break-words">{wordsOf(call)}</span>
              <Switch checked={!hidden.includes(call)} onCheckedChange={on => setHidden(on ? hidden.filter(each => each !== call) : [...hidden, call])} />
            </label></li>)}</ul>
          : <Button type="button" variant="outline" className="justify-self-start" disabled={busy} onClick={() => void run(async () => setCalls((await send<{ calls: string[] }>("GET", `${address(id)}/calls?${new URLSearchParams({ ...owner })}`)).calls))}>{hidden.length ? `All but ${hidden.length}` : "Everything"}<ChevronRightIcon data-icon="inline-end" /></Button>}
      </Group>}
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={onBack}>Back</Button>
      {note && <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(async () => { await send("DELETE", `/api/skills/${note.id}`, { owner: note.owner }); await onDone(); })}>Delete</Button>}
      <Button type="submit" disabled={busy || !text.trim() && !hidden.length}>Save</Button>
    </DialogFooter>
  </form>;
}

const Use = ({ value, onChange }: { value: string; onChange: (value: string) => void }) => <Field>
  <FieldLabel htmlFor="app-use">What do you use it for?</FieldLabel>
  <Textarea id="app-use" rows={2} maxLength={2000} className="max-h-56" placeholder="Leave days, and who works where" value={value} onChange={event => onChange(event.target.value)} />
</Field>;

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
const pickedFrom = ({ name, title, signIn }: Offer): Picked => ({ listed: name, title, signIn });

/** Chooses an app, then who gets it. An app of the list says itself who signs in. */
function AddApp({ first, people, offers, onDone }: { first?: Offer; people: ForApp[]; offers: Offers; onDone: () => void }) {
  const [app, setApp] = useState(first && pickedFrom(first));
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
    {offers.listed.length > 0 && <div className="grid gap-2 sm:grid-cols-2">{offers.listed.map(offer => <Tile key={offer.name} offer={offer} onPick={() => setApp(pickedFrom(offer))} />)}</div>}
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
  return <button type="button" onClick={onPick} className="flex w-full items-center gap-3 rounded-xl bg-card p-3 text-left shadow-raised outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50">
    <AppInitial of={title} />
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
const off = (listed: boolean, { part, any, listed: fromList }: ForApp) => !part.connect ? "Only an admin can do this." : (listed ? fromList : any) ? undefined : listed ? "Not allowed here." : "Only for apps from the list.";

type WhoProps = { app: Picked; people: ForApp[]; onBack: () => void; onDone: () => void; onAdded: (added: { id: string; owner: Owner; problem: string }) => void };

function WhoGetsApp({ app, people, onBack, onDone, onAdded }: WhoProps) {
  const listed = "listed" in app;
  const choices = people.map(each => ({ ...each, off: off(listed, each) }));
  const [title, setTitle] = useState(app.title);
  const [to, setTo] = useState(choices.findIndex(({ off }) => !off));
  const [how, setHow] = useState(0);
  const [use, setUse] = useState("");
  const { busy, error, run } = useWork();
  const { owner } = choices[to]!.part;
  // Alone, one sign-in and one for each are the same.
  const ways = owner.kind === "person" ? signIns.filter(({ signIn }) => signIn !== "shared") : signIns;
  const signIn = app.signIn ?? (ways[how] ?? ways[0]!).signIn;

  async function add() {
    const { id } = await send<{ id: string }>("POST", "/api/apps", { owner, use, ...listed ? { listed: app.listed } : { title, address: app.address, signIn } });
    if (signIn === "none") return onDone();
    // It is added by now, so the next step stays with it. An app without a sign-in page says so, and takes a key.
    await signInTo(id, owner).catch((error: Error) => onAdded({ id, owner, problem: error.message }));
  }
  return <form className="contents" onSubmit={event => { event.preventDefault(); void run(add); }}>
    <DialogHeader><DialogTitle>Connect {app.title}</DialogTitle></DialogHeader>
    <FieldGroup>
      {!listed && <Field><FieldLabel htmlFor="app-title">Name</FieldLabel><Input id="app-title" required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></Field>}
      <Use value={use} onChange={setUse} />
      <Group legend="Who can use it?"><Choices label="Who can use it?" choices={choices} value={to} onChange={value => { setTo(value); setHow(0); }} /></Group>
      {!listed && <Group legend="Whose sign-in?"><Choices label="Whose sign-in?" choices={ways} value={how} onChange={setHow} /></Group>}
    </FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter className="sticky -bottom-4 bg-muted"><Button type="button" variant="ghost" onClick={onBack}>Back</Button><Button type="submit" disabled={busy || !title.trim()}>{signIn === "none" ? "Add it" : signIn === "person" && owner.kind !== "person" ? "Add it and sign in" : "Sign in"}</Button></DialogFooter>
  </form>;
}

const Group = ({ legend, children }: { legend: string; children: ReactNode }) => <FieldSet className="gap-2"><FieldLegend variant="label">{legend}</FieldLegend>{children}</FieldSet>;
