import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { titleFrom } from "../../agents/assistant/app-words.ts";
import type { BuildDraft, CallDraft, Exchange, Input, Places, SignIn, YourApps } from "../../agents/assistant/built-apps.ts";
import { secretBesideData } from "../auth.ts";
import { db } from "../db.ts";
import type { Person } from "../people.ts";
import { Refused } from "../refused.ts";
import type { Sharing } from "../roles.ts";
import { begunSignIn, builtApp, builtCall, builtLog, builtSignIn, insideAddress, user } from "../schema.ts";
import { freeName, nameFrom, onlyReads, type Call } from "./describe.ts";
import { readDocs, readText } from "./docs.ts";
import { McpRefused, toolsOf } from "./mcp.ts";
import { addressOf, allowInside, checkAddress, Inside } from "./outside.ts";
import { seal } from "./seal.ts";
import { credentials, hide } from "./sign-in.ts";

// Apps that people here built, by describing an API or an MCP server of their own to the assistant. This app keeps them
// and makes every call, so it can reach addresses inside the company, and works without LittleDB.

export type App = typeof builtApp.$inferSelect;
export type AppCall = typeof builtCall.$inferSelect;

/** An admin builds apps, and so does whoever an admin lets do it on the People page. */
export const mayBuild = ({ role, builds }: Pick<Person, "role" | "builds">) => role === "admin" || builds;
const mayUse = ({ id, team }: Pick<Person, "id" | "team">) => or(eq(builtApp.owner, id), eq(builtApp.sharing, "all"), and(eq(builtApp.sharing, "team"), eq(builtApp.team, team)));
/** Its owner changes it, and an admin one that others have. */
const mayChange = (person: Person, { owner, sharing }: App) => mayBuild(person) && owner === person.id || person.role === "admin" && (sharing === "team" || sharing === "all");

/** The apps that this person can use. A draft is only for its owner. */
export const appsOf = (person: Pick<Person, "id" | "team">) => db().select().from(builtApp).where(mayUse(person)).orderBy(asc(builtApp.title)).all();

/** What people call the apps they can use now, for the assistant and for whoever names one in a message. */
export const appsFor = (person: Pick<Person, "id" | "team">) => appsOf(person).filter(({ id }) => callsOf(id).some(({ on }) => on)).map(({ id, title, about }) => ({ id, title, about }));

/** One of them, for a request that names it. */
export function appOf(person: Person, id: string) {
  const app = db().select().from(builtApp).where(and(eq(builtApp.id, id), person.role === "admin" ? or(mayUse(person), inArray(builtApp.sharing, ["team", "all"])) : mayUse(person))).get();
  if (!app) throw new Refused(404, `There is no app "${id.slice(0, 60)}" that this person can use.`);
  return app;
}

export function appToChange(person: Person, id: string) {
  const app = appOf(person, id);
  if (!mayChange(person, app)) throw new Refused(403, `Only the person who built ${app.title} can change it, or an admin.`);
  return app;
}

export const callsOf = (app: string) => db().select().from(builtCall).where(eq(builtCall.app, app)).orderBy(asc(builtCall.place)).all();

/** In bytes. The params travel in a token of at most 24,000, and the key for the helpers in it has this a second time. */
const mostToSay = 3000;

/** What the assistant is told about the apps of this person, in every conversation. */
export function yourApps(person: Person): YourApps | undefined {
  const list: YourApps["list"] = [], all = appsFor(person);
  let length = 0;
  for (const app of all) {
    if ((length += Buffer.byteLength(JSON.stringify(app))) > mostToSay) break;
    list.push(app);
  }
  const builds = mayBuild(person);
  return all.length || builds ? { list, ...all.length > list.length && { more: all.length - list.length }, ...builds && { builds } } : undefined;
}

/** Everything in a sign-in that gets a secret or a token, besides the app itself. */
const exchanges = (signIn: SignIn): Exchange[] => signIn.way === "page" ? [signIn.swap, signIn.renew].filter(each => each !== undefined) : signIn.way === "password" ? [signIn.login, ...signIn.renew ? [signIn.renew] : []] : [];
export const asksSecret = (signIn: SignIn) => signIn.way === "key-all" || JSON.stringify(signIn).includes("{secret}");
/** A person does something before they can use it. */
export const eachSignsIn = (signIn: SignIn | null) => signIn !== null && !["key-all", "signed", "none"].includes(signIn.way);

/** Whether the admin who builds it allowed this host inside the network. */
type Allows = (host: string) => boolean;

/** Checks the addresses and the words of a sign-in. Whoever saves it has seen them, so an admin allows one inside the network by that. */
async function checkSignIn(person: Person, signIn: SignIn, allow: Allows) {
  if (signIn.way === "page" || signIn.way === "oauth") addressOf(filled(signIn.way === "page" ? signIn.url : signIn.authorize));
  for (const url of askedBy(signIn).map(addressOf)) await reachable(person, url, allow);
  if (signIn.way === "page" && signIn.gives.in === "code" && !signIn.swap) throw new Refused(400, "A one-time code needs `swap`, the call that gives a token for it.");
}
/** The addresses that this app asks for a token. */
const askedBy = (signIn: SignIn) => signIn.way === "oauth" ? [signIn.token] : exchanges(signIn).map(({ url }) => url);
const filled = (url: string) => url.replace(/\{\w+\}/gu, "x");

/** An address that this app may ask. Inside the network an admin has to allow it: the person here with `allow`, or another one on the Apps page. */
async function reachable(person: Person, url: URL, allow: Allows) {
  try {
    await checkAddress(url);
  } catch (error) {
    if (!(error instanceof Inside)) throw new Refused(400, (error as Error).message);
    if (person.role === "admin" && !allow(error.host)) throw error;
    if (!allowInside(person, error.host)) throw notYet(error);
  }
}
const notYet = ({ host }: Inside) => new Refused(403, `${host} is inside the company's network, so an admin has to allow it first. They see that on their Apps page now.`);

/** The addresses inside the network, for an admin: those that wait for a yes, and those that have one, with the apps there that the admin knows of. */
export function insideAddresses(person: Person) {
  const all = db().select({ host: insideAddress.host, by: user.name, allowed: insideAddress.allowed }).from(insideAddress).leftJoin(user, eq(user.id, insideAddress.wantedBy)).orderBy(desc(insideAddress.at)).all();
  const apps = appsSeenBy(person).map(({ title, url, signIn }) => ({ title, hosts: [url, ...signIn ? askedBy(signIn) : []].map(each => new URL(each).host) }));
  return {
    wanted: all.filter(({ allowed }) => !allowed).map(({ host, by }) => ({ host, by })),
    allowed: all.filter(({ allowed }) => allowed).map(({ host }) => ({ host, apps: apps.filter(({ hosts }) => hosts.includes(host)).map(({ title }) => title) })),
  };
}

/** Its sign-ins and its key are for the address and the way that it had. Nobody keeps one when either changes, and nobody else has the app until it is shared again. */
function beginAgain(id: string) {
  db().delete(builtSignIn).where(eq(builtSignIn.app, id)).run();
  // Whoever is on the sign-in page now would bring back a token of the system before.
  db().delete(begunSignIn).where(eq(begunSignIn.app, id)).run();
  db().update(builtApp).set({ secret: null, sharing: null, team: null }).where(eq(builtApp.id, id)).run();
}

const taken = ["back", "calls", "keys", "inside"];

function makeApp(person: Person, title: string, url: URL, site: string) {
  const known = new Set([...taken, ...db().select({ id: builtApp.id }).from(builtApp).all().map(({ id }) => id)]);
  const id = freeName(nameFrom(title) || "app", known);
  return db().insert(builtApp).values({ id, owner: person.id, kind: "api", title, url: bare(url), site }).returning().get();
}

/** Without what stands behind a question mark, and with no slash at the end. */
const bare = (url: URL) => (url.origin + url.pathname).replace(/\/+$/u, "") + url.search;

/** "https://api.depot.example/v2" is "Depot". */
function titleOf(url: URL) {
  const parts = url.hostname.split(".").filter(part => !["api", "www", "mcp", "app"].includes(part));
  const name = /^[\d.]+$|:/u.test(url.hostname) ? "App" : parts.length > 1 ? parts.at(-2)! : parts[0] ?? "App";
  return name.replace(/^./u, first => first.toUpperCase());
}

/** What the assistant hears after each step. */
export type Built = {
  app: string; title: string; address: string; state: string;
  calls: { name: string; does: string; on?: true; asks?: true }[] | string;
  /** What the description says about signing in. */ signInSays?: unknown;
  /** The documentation, when the assistant has to find the calls in it. */ page?: string; cut?: true;
  /** Why the last sign-in of this person didn't work, and whether a secret went along, because the assistant never sees one. */ signInProblem?: string;
  /** What the page shows the person now. */ shows?: "sign-in" | "share";
  problems?: string[];
};

/** Makes an app or changes one, as the assistant says it. What needs a person, such as a secret or who gets it, only shows a card. */
export async function build(person: Person, { app: id, title, address, read, about, note, calls, use, signIn, share, text }: BuildDraft & { /** A file that `read` names. */ text?: string }, site: string, allowed: string[] = []): Promise<Built> {
  const allow: Allows = host => allowed.includes(host);
  if (!mayBuild(person)) throw new Refused(403, "Only admins can build apps, and the people they let do it on the People page.");
  const problems: string[] = [];
  const url = address === undefined ? undefined : addressOf(address);
  if (url) await reachable(person, url, allow);
  const docs = text !== undefined ? undefined : read && /^https?:\/\/\S+$/iu.test(read.trim()) ? addressOf(read.trim()) : undefined;
  if (docs) await reachable(person, docs, allow);
  let app = id === undefined ? undefined : appToChange(person, id);

  // The description can name the address, so it is read before there is an app.
  const begun = app ?? { url: "", kind: "api" as const, signIn: null };
  const found = read === undefined ? undefined : docs ? await describe(docs, person, app).catch(error => {
    // Its pages can lead to another address, which is inside the network.
    if (error instanceof Inside && person.role !== "admin" && !allowInside(person, error.host)) throw notYet(error);
    throw error;
  }) : readText(text ?? read);
  const server = found && "server" in found;
  const described = found && "calls" in found ? found : undefined;
  // Where the documentation stands is a first guess. The assistant reads the page and says better.
  const guess = !app && !url && docs && found && "page" in found ? new URL(docs.origin) : undefined;
  const at = url ?? (server ? docs : !begun.url && described?.url ? addressOf(described.url) : guess);
  if (at && at !== url) await reachable(person, at, allow);
  if (signIn) await checkSignIn(person, signIn, allow);
  // Nothing is written before every address is allowed, and nothing waits from here on. So a No leaves all as it was.
  app &&= appToChange(person, app.id);
  if (!app) {
    if (!at) throw new Refused(400, described ? "The description doesn't say where the API is. Give its `address`." : "Give the `address` of the API. Then the calls can be added.");
    app = makeApp(person, title ?? described?.title ?? titleOf(at), at, site);
  } else if (at && bare(at) !== app.url) {
    beginAgain(app.id);
    problems.push("It has another address now. So it is a draft again, and everybody signs in anew.");
  }
  const set = { ...title && { title }, ...at && { url: bare(at) }, ...about !== undefined && { about: about.trim() }, ...note !== undefined ? { note: note.trim() } : server && found.note && !app.note ? { note: found.note.slice(0, 4000) } : {}, ...found && { kind: server ? "mcp" as const : "api" as const } };
  if (Object.keys(set).length) db().update(builtApp).set(set).where(eq(builtApp.id, app.id)).run();
  if (described) keepFound(app.id, described.calls);
  if (guess) problems.push("The documentation doesn't say where the API is, so its address is a guess. Give the right `address`.");
  for (const call of calls ?? []) problems.push(...changeCall(app.id, call));
  if (use) problems.push(...useOnly(app.id, use));
  if (found && "status" in found) problems.push(found.status === 401 || found.status === 403 ? "It wants a sign-in before it says what it can do. Set up the sign-in, or let this person sign in, then read it again." : `It answered ${found.status}.`);
  let shows: Built["shows"];
  if (signIn) {
    // Nothing is secret in one without a sign-in, so nobody has to look at it.
    if (signIn.way === "none") saveWay(app.id, signIn);
    else {
      db().update(builtApp).set({ wanted: signIn }).where(eq(builtApp.id, app.id)).run();
      shows = "sign-in";
    }
  }
  if (share && !shows) {
    if (callsOf(app.id).some(({ on }) => on)) shows = "share";
    else problems.push("None of its calls is on, so there is nothing to share yet.");
  }
  const now = appToChange(person, app.id), failed = failedSignIn(person, now);
  return {
    app: now.id, title: now.title, address: now.url, state: stateWords(now), calls: callWords(callsOf(now.id)),
    ...described?.signIn !== undefined && { signInSays: described.signIn }, ...found && "page" in found && { page: found.page, ...found.cut && { cut: true } },
    ...failed && { signInProblem: `${failed.problem} ${now.secret ? "The secret that the person typed into the form went along." : "No secret is saved."}` }, ...shows && { shows }, ...problems.length && { problems },
  };
}

const stateWords = ({ sharing, team, signIn, wanted }: App) => [
  sharing === null ? "A draft, only for this person." : sharing === "me" ? "On, only for this person." : sharing === "team" ? `On, for everyone in ${team}.` : "On, for everyone.",
  wanted ? "The person hasn't saved the form for the sign-in yet." : signIn ? `Sign-in: ${signIn.way}.` : "No sign-in is set, so calls go out without one.",
].join(" ");

/** So much of a long list. The rest is there for find_app_calls. */
function callWords(calls: AppCall[]): Built["calls"] {
  if (!calls.length) return "None yet.";
  const all = calls.toSorted((a, b) => Number(b.on) - Number(a.on)).map(({ name, about, method, path, on, asks }) => ({ name, does: `${method} ${path}${about && ` ${about.slice(0, 120)}`}`, ...on && { on }, ...asks && { asks } }));
  const most = 200;
  return all.length <= most ? all : [...all.slice(0, most), { name: "…", does: `${all.length - most} more. Read a part of the description, or find them with find_app_calls and this app.` }];
}

/** What is at an address: an MCP server, a description, or a page. Behind the app's sign-in it is read as the person who asks for it. */
async function describe(url: URL, person: Person, app?: App) {
  const mine = app && new URL(app.url).origin === url.origin ? await credentials(app, person) : undefined;
  const { headers, hidden } = typeof mine === "object" ? mine : { headers: {}, hidden: [] };
  const failed = (error: unknown) => error instanceof Inside ? error : new Refused(502, hide((error as Error).message, hidden));
  // Most MCP servers say so in their address. Any other is asked once its documentation led nowhere.
  const server = async () => ({ server: true as const, url: undefined, signIn: undefined, ...JSON.parse(hide(JSON.stringify(await toolsOf(url, headers)), hidden)) as Awaited<ReturnType<typeof toolsOf>> });
  if (app?.kind === "mcp" || /\bmcp\b|\/sse\b/iu.test(url.hostname + url.pathname)) {
    try {
      return await server();
    } catch (error) {
      if (error instanceof Inside) throw error;
      if (error instanceof McpRefused && (error.status === 401 || error.status === 403)) return { server: true as const, status: error.status, note: undefined };
      if (app?.kind === "mcp") throw failed(error);
    }
  }
  try {
    const docs = await readDocs(url, { headers, hidden });
    if ("calls" in docs || "page" in docs) return docs;
    return await server().catch(() => docs);
  } catch (error) {
    throw failed(error);
  }
}

/** Puts the calls of a description in the place of those that it had before. What somebody picked or added by hand stays. */
function keepFound(app: string, calls: Call[]) {
  const before = new Map(callsOf(app).map(call => [call.name, call]));
  db().transaction(tx => {
    tx.delete(builtCall).where(and(eq(builtCall.app, app), eq(builtCall.found, true))).run();
    calls.forEach((call, place) => {
      const had = before.get(call.name);
      if (had && !had.found) return;
      const { name, title, about, method, path, input, places, asks } = call;
      // What a person chose stays while it is the same call. But an MCP server can say later that a tool changes something, and one that went out alone then asks again.
      const set = had && had.method === method && had.path === path && !(method === "MCP" && asks && had.alone) ? { asks: had.asks, alone: had.alone } : { asks, alone: !asks };
      tx.insert(builtCall).values({ app, name, title, about, method, path, input, places, ...set, on: had?.on ?? false, found: true, place }).run();
    });
  });
}

function useOnly(app: string, names: string[]) {
  const known = new Set(callsOf(app).map(({ name }) => name));
  db().update(builtCall).set({ on: false }).where(eq(builtCall.app, app)).run();
  db().update(builtCall).set({ on: true }).where(and(eq(builtCall.app, app), inArray(builtCall.name, names))).run();
  return names.filter(name => !known.has(name)).map(name => `There is no call ${name}.`);
}

/** Adds a call from the words of a documentation, or repairs one. Whether it asks first can only get stricter here: a person decides that on the page. */
function changeCall(app: string, draft: CallDraft): string[] {
  const before = callsOf(app).find(({ name }) => name === draft.name);
  const method = draft.method?.toUpperCase() ?? before?.method;
  const [path, query = ""] = (draft.path ?? before?.path ?? "").split("?") as [string, string?];
  if (!method || !path && !before) return [`${draft.name} needs a method and a path.`];
  const mcp = before?.method === "MCP";
  const same = before && draft.input === undefined && draft.path === undefined && draft.method === undefined;
  let { input, places } = before ?? { input: { type: "object", properties: {} } as Input, places: {} as Places };
  if (!same && !mcp) {
    const within = [...path.matchAll(/\{(\w+)\}/gu)].map(([, name]) => name!), behind = query.split("&").map(each => each.split("=")[0]!).filter(Boolean);
    const properties: Input["properties"] = draft.input ?? { ...before?.input.properties };
    for (const name of [...within, ...behind]) properties[name] ??= { type: "string" };
    for (const name of within) if (before && !draft.input && before.places[name] === undefined) properties[name] = { type: "string" };
    places = Object.fromEntries(Object.keys(properties).map(name => {
      const had = before?.places[name];
      return [name, within.includes(name) ? { in: "path" } : behind.includes(name) ? { ...had?.in === "query" && had, in: "query" } : had && had.in !== "path" && draft.method === undefined ? had : { in: onlyReads(method) || method === "DELETE" ? "query" : draft.form ? "form" : "body" }];
    }));
    const required = [...new Set([...within, ...draft.required ?? before?.input.required ?? []])].filter(name => name in properties);
    input = { type: "object", properties, ...required.length && { required } };
  } else if (mcp && draft.input) input = { ...input, properties: { ...input.properties, ...draft.input } };
  if (draft.form) places = Object.fromEntries(Object.entries(places).map(([name, place]) => [name, place.in === "body" ? { ...place, in: "form" } : place]));
  if (draft.required && !mcp) input = { ...input, required: draft.required.filter(name => name in input.properties) };
  // A call that somebody set to go out without asking stays so only while it does the same thing.
  const kept = before && before.method === method && (mcp || before.path === path) ? before : { asks: !onlyReads(method), alone: onlyReads(method) };
  const set = { title: before?.title ?? titleFrom(draft.name), about: draft.about ?? before?.about ?? "", method, path: mcp ? before!.path : path.startsWith("/") || !path ? path : `/${path}`, input, places, asks: draft.asks ?? kept.asks, alone: kept.alone, found: before?.found ?? false };
  db().insert(builtCall).values({ app, name: draft.name, ...set, on: true, place: before?.place ?? callsOf(app).length }).onConflictDoUpdate({ target: [builtCall.app, builtCall.name], set }).run();
  return [];
}

function saveWay(id: string, signIn: SignIn) {
  const app = db().select().from(builtApp).where(eq(builtApp.id, id)).get()!;
  if (JSON.stringify(app.signIn) !== JSON.stringify(signIn)) beginAgain(id);
  db().update(builtApp).set({ signIn, wanted: null }).where(eq(builtApp.id, id)).run();
}

/** The person saves the form for the sign-in. They have seen where each secret goes. A key that was saved before stays only while nothing else changes. */
export async function saveSignIn(person: Person, id: string, signIn: SignIn, secret?: string) {
  const app = appToChange(person, id);
  await checkSignIn(person, signIn, () => true);
  const same = JSON.stringify(app.signIn) === JSON.stringify(signIn);
  if (asksSecret(signIn) && !secret && !(same && app.secret)) throw new Refused(400, `Paste ${app.title}'s key.`);
  saveWay(id, signIn);
  if (secret) {
    // Everybody signed in with the key before.
    if (same && app.secret) db().delete(builtSignIn).where(eq(builtSignIn.app, id)).run();
    db().update(builtApp).set({ secret: seal(secret, `${id} secret`) }).where(eq(builtApp.id, id)).run();
  }
}

/** Who can use it. Only a person's click gets here. */
export function shareApp(person: Person, id: string, sharing: Sharing) {
  const app = appToChange(person, id);
  if (!callsOf(id).some(({ on }) => on)) throw new Refused(409, "None of its calls is on, so there is nothing to share yet.");
  if (app.wanted) throw new Refused(409, "Save how people sign in first.");
  db().update(builtApp).set({ sharing, team: sharing === "team" ? person.team : null }).where(eq(builtApp.id, id)).run();
}

/** What a person changes beside the chat. */
export function changeApp(person: Person, id: string, { calls = {}, ...set }: { title?: string; about?: string; note?: string; calls?: Record<string, { on?: boolean; asks?: boolean; alone?: boolean }> }) {
  appToChange(person, id);
  if (Object.keys(set).length) db().update(builtApp).set(set).where(eq(builtApp.id, id)).run();
  for (const [name, change] of Object.entries(calls)) if (Object.keys(change).length) db().update(builtCall).set(change).where(and(eq(builtCall.app, id), eq(builtCall.name, name))).run();
}

export function removeBuiltApp(person: Person, id: string) {
  db().delete(builtApp).where(eq(builtApp.id, appToChange(person, id).id)).run();
}

/** What goes with a person who is removed. Apps that others have stay, and admins look after them. */
export function forgetApps(person: string) {
  db().delete(builtApp).where(and(eq(builtApp.owner, person), or(isNull(builtApp.sharing), eq(builtApp.sharing, "me")))).run();
}

/** An app as the page shows it. `mine` is what this person can do with it. */
export type Shown = {
  id: string; title: string; about: string; kind: App["kind"];
  sharing: Sharing | null; team?: string;
  /** With `on` their chats can use it. They sign in first with `sign-in`, and again with `again`, once the app ended that. `unset` is one whose sign-in isn't saved. */
  state: "on" | "sign-in" | "again" | "unset";
  /** What a person does to sign in, and where they find their key. */
  way?: SignIn["way"]; find?: string;
  may: { change: boolean };
};

/** Everything about it, for whoever can change it. */
export type Whole = Shown & {
  url: string; note: string; signIn?: SignIn; wanted?: SignIn; secret: boolean;
  /** The server has no BETTER_AUTH_SECRET, so a backup of its data folder also has what opens the secrets. */ beside?: true;
  /** The line in the log about their last sign-in, when it didn't work. */ failed?: number;
  /** Where the sign-in page sends people back to, and where the other side reads Pebble's key. */
  back: string; keys: string;
  /** The team of the person who shares it, and who is in it. */
  for: { team: string; people: string[] };
  calls: (Pick<AppCall, "name" | "title" | "about" | "method" | "path" | "on" | "asks" | "alone"> & { last?: { status: number | null; ms: number | null; problem: string | null; answer: string | null } })[];
  log: { id: number; at: string; who?: string; what: string; status: number | null; ms: number | null; problem: string | null; asked: string | null; answer: string | null }[];
};

function stateFor(person: Pick<Person, "id">, { id, signIn, wanted }: App): Shown["state"] {
  if (!signIn) return wanted ? "unset" : "on";
  if (!eachSignsIn(signIn)) return "on";
  const mine = db().select().from(builtSignIn).where(and(eq(builtSignIn.app, id), eq(builtSignIn.person, person.id))).get();
  return !mine ? "sign-in" : mine.over ? "again" : "on";
}

export function shownTo(person: Person, app: App): Shown {
  const { id, title, about, kind, sharing, team, signIn } = app;
  return { id, title, about, kind, sharing, ...team !== null && { team }, state: stateFor(person, app), ...signIn && { way: signIn.way, ...signIn.way === "key-each" && signIn.find && { find: signIn.find } }, may: { change: mayChange(person, app) } };
}

/** An admin sees every app that others have, because they look after them. */
const appsSeenBy = (person: Person) => person.role === "admin" ? db().select().from(builtApp).where(or(mayUse(person), inArray(builtApp.sharing, ["team", "all"]))).orderBy(asc(builtApp.title)).all() : appsOf(person);

/** For the Apps page. */
export const appsToShow = (person: Person) => appsSeenBy(person).map(app => shownTo(person, app));

/** So many lines of the log. */
const logged = 200;

export function wholeOf(person: Person, id: string): Whole | Shown {
  const app = appOf(person, id), shown = shownTo(person, app);
  if (!shown.may.change) return shown;
  const { url, note, signIn, wanted, secret, site } = app, failed = failedSignIn(person, app);
  const log = db().select({ line: builtLog, name: user.name }).from(builtLog).leftJoin(user, eq(user.id, builtLog.person)).where(eq(builtLog.app, id)).orderBy(desc(builtLog.id)).limit(logged).all();
  // What somebody else asked is theirs. Of that there is only how it went.
  const lines: Whole["log"] = log.map(({ name, line: { person: who, asked, answer, at, app: _, ...line } }) => ({ ...line, at: at.toISOString(), ...who === person.id ? { asked, answer } : { who: name ?? "Somebody", asked: null, answer: null } }));
  return {
    ...shown, url, note, ...signIn && { signIn }, ...wanted && { wanted }, secret: secret !== null, ...secretBesideData() && { beside: true }, ...failed && { failed: failed.id }, back: backTo(site), keys: `${site}/api/built-apps/keys`,
    for: { team: person.team, people: db().select({ name: user.name }).from(user).where(and(eq(user.team, person.team), eq(user.banned, false))).all().map(({ name }) => name) },
    calls: callsOf(id).map(({ name, title, about, method, path, on, asks, alone }) => {
      const last = lines.find(line => line.what === `${method} ${path}` && !line.who);
      return { name, title, about, method, path, on, asks, alone, ...last && { last: { status: last.status, ms: last.ms, problem: last.problem, answer: last.answer } } };
    }),
    log: lines,
  };
}

/** The person's own mistake, and nothing that the setup could repair. */
export const wrongPassword = "The name or the password is wrong.";

/** Why this person's last sign-in didn't work. Nothing once one did. */
function failedSignIn(person: Pick<Person, "id">, app: App) {
  const last = signsInNow(person, app) ? undefined : lastSignIn(person, app.id);
  return last?.problem && last.problem !== wrongPassword ? { id: last.id, problem: last.problem } : undefined;
}
const signsInNow = (person: Pick<Person, "id">, app: App) => stateFor(person, app) === "on";

/** How this person's last sign-in went, for the page that they come back to. */
export function lastSignIn({ id: person }: Pick<Person, "id">, id: string) {
  const last = db().select({ id: builtLog.id, title: builtApp.title, problem: builtLog.problem }).from(builtLog).innerJoin(builtApp, eq(builtApp.id, builtLog.app))
    .where(and(eq(builtLog.app, id), eq(builtLog.person, person), eq(builtLog.what, "Signed in"))).orderBy(desc(builtLog.id)).limit(1).get();
  return last && { id: last.id, title: last.title, problem: last.problem ?? undefined };
}

export const backTo = (site: string) => `${site}/api/built-apps/back`;

export type LogLine = Omit<typeof builtLog.$inferInsert, "id" | "app" | "person" | "at">;

/** Writes down how it went. What was asked and answered stays only of its owner's own calls, because the owner repairs it with that. */
export function log(app: App, person: Pick<Person, "id">, { asked, answer, ...line }: LogLine) {
  const own = app.owner === person.id;
  const { id } = db().insert(builtLog).values({ ...line, app: app.id, person: person.id, at: new Date(), ...own && { asked, answer } }).returning({ id: builtLog.id }).get();
  // Only now and then, so that not every call has to look.
  if (id % 50 === 0) {
    const old = db().select({ id: builtLog.id }).from(builtLog).where(eq(builtLog.app, app.id)).orderBy(desc(builtLog.id)).limit(1000).offset(logged * 2).all();
    if (old.length) db().delete(builtLog).where(inArray(builtLog.id, old.map(({ id }) => id))).run();
  }
}
