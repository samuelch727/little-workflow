import { randomBytes } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import { assistantsOf, stopWatching } from "./assistants.ts";
import { auth, openSignUp } from "./auth.ts";
import { assistant } from "./brand.ts";
import { forgetApps } from "./built-apps/apps.ts";
import { db } from "./db.ts";
import { forgetFunctions } from "./functions.ts";
import { leaveAlone } from "./groups.ts";
import { forget } from "./littledb.ts";
import { Refused } from "./refused.ts";
import { firstTeam, type Role } from "./roles.ts";
import { checkRooms } from "./rooms.ts";
import { invitation, teamNotes, user } from "./schema.ts";
import { pauseTriggers, resumeTriggers } from "./triggers.ts";

export type Person = {
  id: string; name: string; email: string; role: Role; team: string;
  /** `removing` is a person LittleDB has not finished deleting. */
  state: "active" | "invited" | "blocked" | "removing";
  /** An admin lets them build apps. See `built-apps/apps.ts`. */
  builds: boolean;
};

const invitationDays = 7;
const removing = "removing";

/** The signed-in person, read from the database on every call. */
export async function personFrom(headers: Headers): Promise<Person | null> {
  // Only the browser's own call to /api/auth/get-session makes a session longer, because only that one can renew the cookie.
  const session = await auth().api.getSession({ headers, query: { disableRefresh: true } });
  if (!session || session.user.banned) return null;
  const { id, name, email, role, team, builds } = session.user;
  return { id, name, email, role: role as Role, team, state: "active", builds: builds === true };
}

/** The sign-in on this device. */
export async function sessionFrom(headers: Headers) {
  return (await auth().api.getSession({ headers, query: { disableRefresh: true } }))?.session.id;
}

export function hasAccounts() {
  return db().select().from(user).limit(1).get() !== undefined;
}

type NewAccount = { name: string; email: string; password: string };

/** The first person becomes the admin. After that, sign-up is closed unless `openSignUp` says otherwise. */
export async function signUp(account: NewAccount) {
  const first = !hasAccounts();
  const closed = new Refused(403, "An admin invites people here.");
  if (!first && !openSignUp) throw closed;
  try {
    await auth().api.createUser({
      body: { ...account, role: first ? "admin" : "member", data: { team: firstTeam, ...first && { firstAccount: "yes" } } },
    });
  } catch (error) {
    // Somebody else made the first account at the same moment.
    if (first && hasAccounts()) throw closed;
    throw error;
  }
}

/** Everyone with an account, then everyone who has not used their invitation. */
export function listPeople(): Person[] {
  const people = db().select().from(user).orderBy(asc(user.createdAt)).all();
  const invited = db().select().from(invitation).orderBy(asc(invitation.email)).all();
  return [
    ...people.map(({ id, name, email, role, team, banned, banReason, builds }): Person => (
      { id, name, email, role, team, state: !banned ? "active" : banReason === removing ? "removing" : "blocked", builds }
    )),
    ...invited.map(({ id, email, role, team }): Person => ({ id, name: email.split("@")[0]!, email, role, team, state: "invited", builds: false })),
  ];
}

/** A person who can use the app now, for a request that proves who it is for in another way than a session. */
export function activePerson(id: string) {
  return listPeople().find(person => person.id === id && person.state === "active");
}

function findPerson(id: string) {
  const person = listPeople().find(each => each.id === id);
  if (!person) throw new Refused(404, "This person is not here any more.");
  return person;
}

/** The name of the notes a team reads. Each team has its own, unless an admin lets it read another team's. */
export function notesOf(team: string) {
  return db().select().from(teamNotes).where(eq(teamNotes.team, team)).get()?.notes ?? team;
}

export type TeamNotes = { team: string; notes: string; people: string[] };

/** Every team with somebody in it, the notes it reads, and its people. */
export function listTeams(): TeamNotes[] {
  const here = listPeople().filter(({ state }) => state === "active" || state === "invited");
  return [...Map.groupBy(here, ({ team }) => team)].map(([team, people]) => ({
    team, notes: notesOf(team), people: people.filter(({ state }) => state === "active").map(({ name }) => name),
  }));
}

/** Lets a team read another team's notes, or its own again. Each of its people then gets new conversations: see `talkWith` in `chats.ts`. */
export function giveNotes(team: string, notes: string) {
  const teams = listTeams();
  if (![team, notes].every(name => teams.some(each => each.team === name || each.notes === name))) throw new Refused(404, "This team is not here any more.");
  db().insert(teamNotes).values({ team, notes }).onConflictDoUpdate({ target: teamNotes.team, set: { notes } }).run();
}

/** Teams share a memory by name, so "sales" becomes "Sales" when that team exists. */
function knownTeam(team: string) {
  return listPeople().find(person => person.team.toLowerCase() === team.toLowerCase())?.team ?? team;
}

/** Makes an invitation, or renews the one this email already has. Its id is the secret in the link. */
export function invite({ email, role, team }: { email: string; role: Role; team: string }, by: Person) {
  if (listPeople().some(person => person.email === email && person.state !== "invited")) {
    throw new Refused(409, `${email} already has an account.`);
  }
  const terms = { role, team: knownTeam(team), invitedBy: by.name, expiresAt: new Date(Date.now() + invitationDays * 86_400_000) };
  return db().insert(invitation).values({ id: randomBytes(24).toString("base64url"), email, ...terms })
    .onConflictDoUpdate({ target: invitation.email, set: terms }).returning().get().id;
}

export function findInvitation(id: string) {
  return db().select().from(invitation).where(and(eq(invitation.id, id), gt(invitation.expiresAt, new Date()))).get();
}

/** Makes the account an invitation is for. The invitation decides the email, the role and the team. */
export async function join(id: string, account: { name: string; password: string }) {
  const found = findInvitation(id);
  if (!found) throw new Refused(404, "This invitation was used or has ended. Ask for a new one.");
  const { email, role, team } = found;
  await auth().api.createUser({ body: { ...account, email, role, data: { team } } });
  db().delete(invitation).where(eq(invitation.id, id)).run();
  return email;
}

export type Change = { role?: Role; team?: string; blocked?: boolean; builds?: boolean };

export async function changePerson(id: string, { role, team, blocked, builds }: Change, headers: Headers) {
  const person = findPerson(id);
  if (person.state === "removing") throw new Refused(409, `${person.name} is being removed.`);
  if (builds !== undefined) db().update(user).set({ builds }).where(eq(user.id, id)).run();
  if (role || team) {
    const table = person.state === "invited" ? invitation : user;
    const had = assistantsOf(person);
    db().update(table).set({ role, team: team && knownTeam(team) }).where(eq(table.id, id)).run();
    checkRooms();
    // The assistants of the team they leave stay with that team.
    const has = new Set(assistantsOf(findPerson(id)).map(each => each.id));
    await stopWatching([id], had.map(each => each.id).filter(each => !has.has(each)));
  }
  if (blocked === undefined || person.state === "invited") return;
  // Blocking also signs the person out everywhere, and works when the assistant can't be reached.
  const { api } = auth();
  if (blocked) await api.banUser({ headers, body: { userId: id } });
  else await api.unbanUser({ headers, body: { userId: id } });
  checkRooms();
  try {
    await (blocked ? pauseTriggers(person) : resumeTriggers(person));
  } catch (error) {
    console.error("A person's triggers could not be changed.", error);
    throw new Refused(502, blocked
      ? `${person.name} is blocked, but ${assistant} still watches things for them. To stop that, allow sign-in and block them again.`
      : `${person.name} can sign in again, but what ${assistant} watches for them is still paused. They can start it on their Watching page.`);
  }
}

/** True when nothing of the person is left. The row stays until LittleDB has deleted everything, so an admin can try again. */
export async function removePerson(id: string, headers: Headers) {
  const person = findPerson(id);
  if (person.state === "invited") {
    db().delete(invitation).where(eq(invitation.id, id)).run();
    return true;
  }
  const { api } = auth();
  await api.banUser({ headers, body: { userId: id, banReason: removing } });
  checkRooms();
  if (!await leaveAlone(person) || !await forget(id)) return false;
  forgetFunctions(id);
  forgetApps(id);
  // Loaded only here, because it brings everything that reads Office files.
  await (await import("./documents.ts")).forgetDocumentsOf(id);
  await api.removeUser({ headers, body: { userId: id } });
  return true;
}
