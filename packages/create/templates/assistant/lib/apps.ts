import type { Addition, AdditionServerPolicy } from "@little-stack/littledb";
import { additions, ask, by, nameOf, one, partsFor, titled, whenOn, whoIn, type Parts } from "./additions.ts";
import { access, type Owner } from "./memory-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";

/** An app that the assistant can use, for one person, a team or the company. To LittleDB it is an MCP server. */
export type App = {
  id: string; title: string;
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

/** The apps of one owner, and whether this person may connect one for them. Whoever writes skills for others can't always do that. */
export type AppPart = { owner: Owner; apps: App[]; connect: boolean };

/** What can be connected: `any` address, only what is `listed`, or nothing. `mine` is for oneself, `others` for a team or everyone. */
export type Offers = { listed: Offer[]; mine: AdditionServerPolicy["people"]; others: AdditionServerPolicy["admins"] };

export type Apps = Parts<AppPart> & { offers: Offers };

/** An app from the list, or one at an address of its own. */
export type NewApp = { listed: string } | { address: string; title: string; signIn: App["signIn"] };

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
      owner, connect,
      apps: [
        ...theirs.filter(isApp).map(each => appOf(each, names, connect)).sort((a, b) => a.title.localeCompare(b.title)),
        ...given.filter(isApp).map(each => ({ ...appOf(each, names, false), fixed: true })),
      ],
    };
  })]);
  return { ...parts, offers };
});

function appOf(each: Extract<Addition, { kind: "server" }>, names: Map<string, string>, manages: boolean): App {
  const { id, name, title, signIn, connected, problem, who, from } = each;
  return {
    id, title: title ?? titled(name), signIn: who.person && signIn === "shared" ? "person" : signIn,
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
  if ("listed" in app) {
    const picked = (await offersFor(person)).listed.find(({ name }) => name === app.listed);
    if (!picked) throw new Refused(404, "This app can't be connected any more.");
    const { name, title, signIn } = picked;
    const { id } = await ask(() => additions().create({ by: asker, kind: "server", name, title, who, listed: name }), "app");
    return { id, signIn };
  }
  const { address: url, title, signIn } = app;
  const { id } = await ask(() => additions().create({ by: asker, kind: "server", name: nameOf(title), title, who, url, signIn }), "app");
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

/** Takes it out for everyone who has it. LittleDB forgets the sign-ins too. */
export async function removeApp(person: Person, owner: Owner, id: string) {
  check(person, owner);
  const { asker, fixed } = await one(person, owner, id);
  if (fixed) throw new Refused(409, "This one comes with the assistant.");
  await ask(() => additions().remove(id, { by: asker }));
}
