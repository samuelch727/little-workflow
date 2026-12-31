import { LittleDBError, littleDBFromEnv, type AdditionBy, type AdditionWho } from "@little-stack/littledb";
import { assistantOf, notesOfAssistant } from "./assistants.ts";
import { everyone, groupsOf } from "./littledb.ts";
import { access, type Owner } from "./memory-access.ts";
import { notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";

// What `skills.ts` and `apps.ts` share. To LittleDB both are additions: things that only the chats of one person, a team
// or the company get.

/** LittleDB decides again who may see and change what, from the groups of the person this app names. */
export function by(person: Person, team = notesOf(person.team)): AdditionBy {
  return { user: person.id, groups: groupsOf(team), roles: [person.role] };
}

/** Who gets it, as LittleDB knows them: the groups that `userToken` signs, or this one person. */
export function whoIn(person: Person, owner: Owner): AdditionWho {
  if (owner.kind === "company") return everyone;
  if (owner.kind === "person") return { ...everyone, person: owner.id };
  return groupsOf(owner.kind === "team" ? owner.id : notesOfAssistant(assistantOf(person, owner.id)));
}
export const same = (a: AdditionWho, b: AdditionWho) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, value]) => b[name] === value);

/** LittleDB's own words where it says no, because they are written for the person who asked. */
export async function ask<T>(work: () => Promise<T>, what = "skill") {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof LittleDBError)) throw error;
    if (error.status === 409) throw new Refused(409, `There is ${what === "app" ? "an" : "a"} ${what} with this name already.`);
    if (error.status >= 400 && error.status < 500) throw new Refused(error.status, error.message);
    console.error("LittleDB did not answer for a skill or an app.", error);
    throw new Refused(502, "LittleDB did not answer. Try again.");
  }
}

export const additions = () => littleDBFromEnv().additions;
/** What this person gets, and what waits for their yes. LittleDB lists one state at a time. */
export const found = async (asker: AdditionBy) => (await Promise.all((["live", "proposed"] as const).map(state => additions().list({ by: asker, state })))).flat();

/** One of this owner that the person may read. */
export async function one(person: Person, owner: Owner, id: string) {
  if (access(person, owner) === "none") throw new Refused(404, "This is not here any more.");
  const who = whoIn(person, owner);
  const asker = by(person, who.team);
  const { addition } = await ask(() => additions().get(id, { by: asker }));
  // One that the project gives to everyone is shown with the company's.
  const given = owner.kind === "company" && !Object.hasOwn(addition.who, "company");
  if (!same(addition.who, who) && !given) throw new Refused(404, "This is not here any more.");
  return { addition, asker, fixed: given || addition.from === "developer" };
}

export function mayChange(person: Person, owner: Owner) {
  if (access(person, owner) !== "forget") throw new Refused(403, owner.kind === "company" ? "Only an admin can do this for everyone." : "You can't change this one.");
}

/** "order-more-tyres" is "Order more tyres". */
export const titled = (name: string) => name.replaceAll("-", " ").replace(/^./u, first => first.toUpperCase());

/** The name in LittleDB, which has only small letters. A title in another script gets one of its own. */
export function nameOf(title: string) {
  const plain = title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z\d]+/gu, "-").slice(0, 64).replace(/^-+|-+$/gu, "");
  return plain || `skill-${Buffer.from(title).toString("hex").slice(0, 32)}`;
}
