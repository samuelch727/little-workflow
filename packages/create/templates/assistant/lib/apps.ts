import type { Addition, AdditionServerPolicy } from "@little-stack/littledb";
import { additions, ask, by, nameOf, one, partsFor, teamShown, whenOn, whoIn, type Parts } from "./additions.ts";
import { forgetNotes, isNote, keepNote } from "./app-notes.ts";
import { appsToShow, mayBuild, insideAddresses, type Shown } from "./built-apps/apps.ts";
import { access, type Owner } from "./memory-access.ts";
import { notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { titled } from "./tags.ts";

/** An app that the assistant can use, for one person, a team or the company. To LittleDB it is an MCP server. */
export type App = {
  id: string; title: string; /** Its name as the assistant calls it, such as `hr-app`. */ server: string;
  /**
   * Whether this person's chats can use it. They can sign in with `connect`, and with `again` when the app has ended their
   * sign-in. With `waiting` somebody else has to do it for all, and with `off` it isn't allowed any more.
   */
  state: "on" | "connect" | "again" | "waiting" | "off";
  /** Nobody signs in, one person does it for all, or each for themselves. */
  signIn: "none" | "shared" | "person";
  /** Who connected it, where others share it. */
  by?: string;
  /** It came with the assistant, so it cannot be taken out here. */
  fixed?: boolean;
};

/** An app that LittleDB's project lets people connect. */
export type Offer = { name: string; title: string; about?: string; signIn: App["signIn"] };

/** Something about an app that the assistant learned from the chats of its owner. It waits for a yes. */
export type Learned = { id: string; title: string; server: string };

/**
 * The apps of one owner. `connect` says whether this person may connect one for them, and `change` whether they may say
 * what these people use an app for. Whoever writes skills for others can do that, but can't always connect an app.
 */
export type AppPart = { owner: Owner; apps: App[]; learned: Learned[]; connect: boolean; change: boolean };

/** What can be connected: `any` address, only what is `listed`, or nothing. `mine` is for oneself, `others` for a team or everyone. */
export type Offers = { listed: Offer[]; mine: AdditionServerPolicy["people"]; others: AdditionServerPolicy["admins"] };

export type Apps = Parts<AppPart> & { offers: Offers };

/** An app from the list, or one at an address of its own. `use` is what its owner uses it for. */
export type NewApp = { use?: string } & ({ listed: string } | { address: string; title: string; signIn: App["signIn"] });

/** An app for others opens somebody's account to all of them, so only an admin connects one. LittleDB checks it again. */
const mayConnect = (person: Person, owner: Owner) => access(person, owner) === "forget" && (owner.kind === "person" || person.role === "admin");

async function offersFor(person: Person): Promise<Offers> {
  const { list, people, admins } = await additions().servers({ by: by(person) });
  return {
    listed: list.map(({ name, title, description, signIn }) => ({ name, title: title ?? titled(name), ...description && { about: description }, signIn })),
    mine: people, others: person.role === "admin" ? admins : "off",
  };
}

const isApp = (each: Addition) => each.kind === "server";

/** Everything that this person's chats can use, and what can be connected. */
export const appsPage = (person: Person, wanted?: string) => whenOn(async (): Promise<Apps> => {
  const [offers, parts] = await Promise.all([offersFor(person), partsFor(person, wanted, (owner, theirs, given, names): AppPart => {
    const connect = mayConnect(person, owner);
    return {
      owner, connect, change: access(person, owner) === "forget",
      learned: theirs.filter(isNote).filter(({ state }) => state === "proposed").map(({ id, name, title, server }) => ({ id, title: title ?? titled(name), server })),
      apps: [
        ...theirs.filter(isApp).map(each => appOf(each, names, connect)).sort((a, b) => a.title.localeCompare(b.title)),
        ...given.filter(isApp).map(each => ({ ...appOf(each, names, false), fixed: true })),
      ],
    };
  })]);
  return { ...parts, offers };
});

/** The apps that people here built, by who has them. This app keeps those itself, so they are there without LittleDB too. */
export type BuiltApps = Record<"yours" | "team" | "company", Shown[]> & {
  /** They can build one. */ builds: boolean;
  /** For an admin: addresses inside the network that somebody needs for one and no admin has allowed yet, and those that one has. */ inside: ReturnType<typeof insideAddresses>;
};

export function builtApps(person: Person, { shown }: Pick<Apps, "shown">): BuiltApps {
  const apps = appsToShow(person);
  return {
    yours: apps.filter(({ sharing }) => sharing === null || sharing === "me"),
    team: apps.filter(({ sharing, team }) => sharing === "team" && notesOf(team!) === shown),
    company: apps.filter(({ sharing }) => sharing === "all"),
    builds: mayBuild(person), inside: person.role === "admin" ? insideAddresses(person) : { wanted: [], allowed: [] },
  };
}

/** The page while LittleDB can't say what is connected. */
export function onlyBuilt(person: Person, wanted?: string): Apps {
  const teams = teamShown(person, wanted), none = (owner: Owner): AppPart => ({ owner, apps: [], learned: [], connect: false, change: false });
  return { yours: none({ kind: "person", id: person.id }), team: none({ kind: "team", id: teams.shown }), company: none({ kind: "company" }), assistants: [], ...teams, offers: { listed: [], mine: "off", others: "off" } };
}

function appOf(each: Extract<Addition, { kind: "server" }>, names: Map<string, string>, manages: boolean): App {
  const { id, name, title, signIn, connected, problem, who, from } = each;
  return {
    id, title: title ?? titled(name), server: name, signIn: who.person && signIn === "shared" ? "person" : signIn,
    state: problem ? "off" : signIn === "none" || connected === true ? "on" : signIn === "shared" && !manages ? "waiting" : connected === "again" ? "again" : "connect",
    ...each.by && !who.person && names.has(each.by.person) && { by: names.get(each.by.person)! }, ...from === "developer" && { fixed: true },
  };
}

function check(person: Person, owner: Owner) {
  if (!mayConnect(person, owner)) throw new Refused(403, "Only an admin can do this for others.");
}

/** Adds one. Most need a sign-in after that. */
export async function addApp(person: Person, owner: Owner, app: NewApp) {
  check(person, owner);
  const who = whoIn(person, owner), asker = by(person, who.team);
  const picked = "listed" in app ? (await offersFor(person)).listed.find(({ name }) => name === app.listed) : { name: nameOf(app.title), title: app.title, signIn: app.signIn };
  if (!picked) throw new Refused(404, "This app can't be connected any more.");
  const { name, title, signIn } = picked;
  const { id } = await ask(() => additions().create({ by: asker, kind: "server", name, title, who, ..."listed" in app ? { listed: name } : { url: app.address, signIn } }), "app");
  try {
    if (app.use) await keepNote(person, owner, name, { text: app.use, hidden: [] });
  } catch (error) {
    // Without this, trying again would say that the app is there already.
    await ask(() => additions().remove(id, { by: asker }));
    throw error;
  }
  return { id, signIn };
}

/** The person as they are in the chats of this owner. */
function asking(person: Person, owner: Owner) {
  if (access(person, owner) === "none") throw new Refused(404, "This app is not here any more.");
  return by(person, whoIn(person, owner).team);
}

/** Whether this person's chats can use it now. */
export async function appState(person: Person, owner: Owner, id: string) {
  const { addition } = await ask(() => additions().get(id, { by: asking(person, owner) }));
  if (addition.kind !== "server") throw new Refused(404, "This app is not here any more.");
  return appOf(addition, new Map(), mayConnect(person, owner));
}

/** The app's own sign-in page. The person comes back to `returnTo`, which calls `finishSignIn`. LittleDB keeps the sign-in, and this app never sees it. */
export async function startSignIn(person: Person, owner: Owner, id: string, returnTo: string) {
  return (await ask(() => additions().signIn(id, { by: asking(person, owner), returnTo }))).url;
}

export async function finishSignIn(person: Person, owner: Owner, id: string, code: string) {
  await ask(() => additions().finishSignIn(id, { by: asking(person, owner), code }));
}

/** For an app that takes a key instead. */
export async function useKey(person: Person, owner: Owner, id: string, key: string) {
  await ask(() => additions().signIn(id, { by: asking(person, owner), key }));
}

export async function signOutOf(person: Person, owner: Owner, id: string) {
  await ask(() => additions().signOut(id, { by: asking(person, owner) }));
}

/** What the assistant can do there, by the names that the app gives it. */
export async function callsOf(person: Person, owner: Owner, id: string) {
  const answer = await ask(() => additions().test(id, { by: asking(person, owner) }));
  if (!answer.ok) throw new Refused(502, "The app did not answer. Try again.");
  return answer.tools;
}

/** Takes it out for everyone who has it, with what they said about it. LittleDB forgets the sign-ins too. */
export async function removeApp(person: Person, owner: Owner, id: string) {
  check(person, owner);
  const { addition, asker, fixed } = await one(person, owner, id);
  if (fixed) throw new Refused(409, "This one comes with the assistant.");
  await ask(() => additions().remove(id, { by: asker }));
  await forgetNotes(person, owner, addition.name);
}
