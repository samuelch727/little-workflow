import { LittleDBError, littleDBFromEnv, type Addition } from "@little-stack/littledb";
import { additions, ask, by, found, mayChange, nameOf, one, same, titled, whoIn } from "./additions.ts";
import { appOf, mayConnect, offersFor, type App, type Offers } from "./apps.ts";
import { assistantsOf, isAssistantNotes, notesOfAssistant, type SharedAssistant } from "./assistants.ts";
import { connection } from "./littledb.ts";
import { access, type Owner } from "./memory-access.ts";
import { listPeople, listTeams, notesOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";

/** How a person, a team or the company wants something done. The assistant reads it when it fits, or keeps to it in every chat. */
export type Skill = {
  id: string; title: string; always: boolean; changedAt: string;
  /** Who wrote it, where others share it. */
  by?: string;
  /** Learned from the chats, and nobody has said yes to it yet. */
  waiting?: boolean;
  /** It came with the assistant, so it cannot be changed here. */
  fixed?: boolean;
};

/** Some skills and apps, and whether this person may change them. Whoever writes skills for others can't always connect an app for them. */
export type SkillPart = { owner: Owner; skills: Skill[]; change: boolean; apps: App[]; connect: boolean };

export type Skills = {
  yours: SkillPart; team: SkillPart; company: SkillPart;
  /** For everyone who has a shared assistant, and only with that one. */
  assistants: (SkillPart & { assistant: SharedAssistant })[];
  /** The team that is shown, every team this person may look at, and the teams that share these. */
  shown: string; choices: string[]; readers: string[];
  /** The apps that can be connected. */
  offers: Offers;
};

/** What a person writes. Without `when` it holds in every chat. */
export type Written = { title: string; when?: string; what: string };

/** Null while the assistant runs on this computer, or when the app's key can't open skills. */
export async function skillsPage(person: Person, wanted?: string): Promise<Skills | null> {
  if (!connection() || littleDBFromEnv().offline) return null;
  const may = (id: string) => access(person, { kind: "team", id }) !== "none";
  const own = notesOf(person.team);
  const shown = wanted && may(wanted) ? wanted : own;
  const shared = assistantsOf(person);
  const names = new Map(listPeople().map(({ id, name }) => [id, id === person.id ? "You" : name]));
  // Everything that a chat of this person with these groups would get, and what waits for a yes.
  const load = (team: string) => found(by(person, team));
  try {
    const [offers, mine, ...others] = await Promise.all([offersFor(person), load(shown), ...shared.filter(({ team }) => team === undefined).map(async assistant => ({ assistant, theirs: await load(notesOfAssistant(assistant)) }))]);
    const part = (owner: Owner, list: Addition[], who = whoIn(person, owner)): SkillPart => {
      const theirs = list.filter(each => same(each.who, who)), connect = mayConnect(person, owner);
      return {
        owner, change: access(person, owner) === "forget", connect,
        skills: theirs.filter(isSkill).map(each => skillOf(each, names)).sort((a, b) => b.changedAt.localeCompare(a.changedAt)),
        apps: theirs.flatMap(each => each.kind === "server" ? appOf(each, names, connect) : []).sort((a, b) => a.title.localeCompare(b.title)),
      };
    };
    const company = part({ kind: "company" }, mine);
    // What the project itself gives everyone, or everyone with a language or a plan.
    const given = mine.filter(({ who }) => !Object.hasOwn(who, "company"));
    const all = {
      skills: [...company.skills, ...given.filter(isSkill).map(each => ({ ...skillOf(each, names), fixed: true }))],
      apps: [...company.apps, ...given.flatMap(each => each.kind === "server" ? { ...appOf(each, names, false), fixed: true } : [])],
    };
    return {
      yours: part({ kind: "person", id: person.id }, mine), team: part({ kind: "team", id: shown }, mine), company: { ...company, ...all }, offers,
      assistants: others.map(({ assistant, theirs }) => ({ ...part({ kind: "assistant", id: assistant.id }, theirs), assistant })),
      shown, choices: [...new Set([own, shown, ...listTeams().map(({ notes }) => notes)])].filter(may).sort(),
      readers: listTeams().filter(({ notes }) => notes === shown).map(({ team }) => team),
    };
  } catch (error) {
    if (error instanceof LittleDBError && (error.status === 401 || error.status === 403)) return null;
    throw error;
  }
}

const isSkill = ({ kind }: Addition) => kind !== "server";

function skillOf(each: Addition, names: Map<string, string>): Skill {
  const { id, kind, name, title, who, state, from, updatedAt, createdAt } = each;
  return {
    id, title: title ?? titled(name), always: kind === "rule", changedAt: updatedAt ?? createdAt ?? "",
    ...each.by && !who.person && names.has(each.by.person) && { by: names.get(each.by.person)! },
    ...state === "proposed" && { waiting: true }, ...from === "developer" && { fixed: true },
  };
}

/** What it says, for somebody who opens it. */
export async function readSkill(person: Person, owner: Owner, id: string): Promise<Written> {
  const { addition } = await one(person, owner, id);
  if (addition.kind === "server") throw new Refused(404, "This skill is not here any more.");
  const title = addition.title ?? titled(addition.name);
  if (addition.kind === "rule") return { title, what: addition.text };
  return { title, when: untitled(addition.description, title), what: withoutHead(addition.files["SKILL.md"]!) };
}

// The assistant sees only the description before it opens a skill, so the title is in it.
const described = ({ title, when }: Written) => `${title}: ${when}`;
const untitled = (description: string, title: string) => description.startsWith(`${title}: `) ? description.slice(title.length + 2) : description;
const withoutHead = (file: string) => file.replace(/^---\r?\n.*?\r?\n---(?:\r?\n|$)/su, "").trim();

const contentOf = (written: Written) => written.when === undefined
  ? { kind: "rule" as const, text: written.what }
  : { kind: "skill" as const, description: described(written), files: { "SKILL.md": written.what } };

/** Writes a new one for its owner. */
export async function writeSkill(person: Person, owner: Owner, written: Written) {
  mayChange(person, owner);
  const who = whoIn(person, owner);
  await ask(() => additions().create({ by: by(person, who.team), name: nameOf(written.title), title: written.title, who, ...contentOf(written) }));
}

/**
 * Changes one, also who gets it. LittleDB keeps who gets a skill for good, so for other people a new one is
 * written first, and only then the old one goes.
 */
export async function changeSkill(person: Person, owner: Owner, id: string, to: Owner, written: Written) {
  mayChange(person, owner);
  const { addition, asker, fixed } = await one(person, owner, id);
  if (fixed) throw new Refused(409, "This one comes with the assistant.");
  const { kind, ...content } = contentOf(written);
  if (kind !== addition.kind || !same(whoIn(person, to), addition.who)) {
    await writeSkill(person, to, written);
    await ask(() => additions().remove(id, { by: asker }));
    return;
  }
  await ask(() => additions().update(id, { by: asker, title: written.title, ...content as { text: string } | { description: string; files: Record<string, string> } }));
}

/** Says yes to one that was learned from the chats. */
export async function useSkill(person: Person, owner: Owner, id: string) {
  mayChange(person, owner);
  const { asker } = await one(person, owner, id);
  await ask(() => additions().approve(id, { by: asker }));
}

export async function removeSkill(person: Person, owner: Owner, id: string) {
  mayChange(person, owner);
  const { asker, fixed } = await one(person, owner, id);
  if (fixed) throw new Refused(409, "This one comes with the assistant.");
  await ask(() => additions().remove(id, { by: asker }));
}

/** Takes out everything that only a shared assistant had. */
export async function forgetSkills(person: Person, assistant: Pick<SharedAssistant, "id" | "team">) {
  const team = notesOfAssistant(assistant);
  if (!connection() || littleDBFromEnv().offline || !isAssistantNotes(team)) return;
  const asker = by(person, team);
  const theirs = (await found(asker)).filter(({ who }) => who.team === team);
  await Promise.all(theirs.map(({ id }) => additions().remove(id, { by: asker })));
}
