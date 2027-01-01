import { LittleDBError, littleDBFromEnv, type Addition, type AdditionBy, type AdditionWho } from "@little-stack/littledb";
import { assistantOf, assistantsOf, notesOfAssistant, type SharedAssistant } from "./assistants.ts";
import { connection, everyone, groupsOf } from "./littledb.ts";
import { access, type Owner } from "./memory-access.ts";
import { listPeople, listTeams, notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";

// What `skills.ts`, `apps.ts` and `better-workflows.ts` share. To LittleDB all of them are additions: things that only the
// chats of one person, a team or the company get.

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
export async function ask<T>(work: () => Promise<T>, what: "skill" | "app" | "workflow" = "skill") {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof LittleDBError)) throw error;
    if (error.status === 409 && what !== "workflow") throw new Refused(409, `There is ${what === "app" ? "an" : "a"} ${what} with this name already.`);
    if (error.status >= 400 && error.status < 500) throw new Refused(error.status, error.message);
    console.error(`LittleDB did not answer for ${what === "app" ? "an" : "a"} ${what}.`, error);
    throw new Refused(502, "LittleDB did not answer. Try again.");
  }
}

export const additions = () => littleDBFromEnv().additions;
/** What this person gets, and what waits for their yes. LittleDB lists one state at a time. */
export const found = async (asker: AdditionBy) => (await Promise.all((["live", "proposed"] as const).map(state => additions().list({ by: asker, state })))).flat();

/** The skills or the apps of a page, by who has them. */
export type Parts<Part> = {
  yours: Part; team: Part; company: Part;
  /** For everyone who has a shared assistant, and only with that one. */
  assistants: (Part & { assistant: SharedAssistant })[];
  /** The team that is shown, every team this person may look at, and the teams that share these. */
  shown: string; choices: string[]; readers: string[];
};

/** `given` is what the project itself gives everyone, or everyone with a language or a plan. It is shown with the company's. */
type PartOf<Part> = (owner: Owner, theirs: Addition[], given: Addition[], names: Map<string, string>) => Part;

/** The team that a page shows this person, their own without `wanted`. */
export function teamShown(person: Person, wanted?: string): Pick<Parts<unknown>, "shown" | "choices" | "readers"> {
  const may = (id: string) => access(person, { kind: "team", id }) !== "none";
  const own = notesOf(person.team), teams = listTeams();
  const shown = wanted && may(wanted) ? wanted : own;
  return {
    shown, choices: [...new Set([own, shown, ...teams.map(({ notes }) => notes)])].filter(may).sort(),
    readers: teams.filter(({ notes }) => notes === shown).map(({ team }) => team),
  };
}

/** Everything that this person's chats get, by who has it. */
export async function partsFor<Part>(person: Person, wanted: string | undefined, partOf: PartOf<Part>): Promise<Parts<Part>> {
  const teams = teamShown(person, wanted), { shown } = teams;
  const names = new Map(listPeople().map(({ id, name }) => [id, id === person.id ? "You" : name]));
  const load = (team: string) => found(by(person, team));
  const [mine, ...others] = await Promise.all([load(shown), ...assistantsOf(person).filter(({ team }) => team === undefined).map(async assistant => ({ assistant, theirs: await load(notesOfAssistant(assistant)) }))]);
  const part = (owner: Owner, list: Addition[], given: Addition[] = []) => {
    const who = whoIn(person, owner);
    return partOf(owner, list.filter(each => same(each.who, who)), given, names);
  };
  return {
    yours: part({ kind: "person", id: person.id }, mine), team: part({ kind: "team", id: shown }, mine),
    company: part({ kind: "company" }, mine, mine.filter(({ who }) => !Object.hasOwn(who, "company"))),
    assistants: others.map(({ assistant, theirs }) => ({ ...part({ kind: "assistant", id: assistant.id }, theirs), assistant })),
    ...teams,
  };
}

/** Null while the assistant runs on this computer, or when the app's key can't open skills and apps. */
export async function whenOn<T>(load: () => Promise<T>) {
  if (!connection() || littleDBFromEnv().offline) return null;
  try {
    return await load();
  } catch (error) {
    if (error instanceof LittleDBError && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}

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

/** The name in LittleDB, which has only small letters. A title in another script gets one of its own. */
export function nameOf(title: string) {
  const plain = title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z\d]+/gu, "-").slice(0, 64).replace(/^-+|-+$/gu, "");
  return plain || `skill-${Buffer.from(title).toString("hex").slice(0, 32)}`;
}
