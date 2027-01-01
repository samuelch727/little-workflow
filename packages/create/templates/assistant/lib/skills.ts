import { littleDBFromEnv, type Addition } from "@little-stack/littledb";
import { additions, ask, by, found, mayChange, nameOf, one, partsFor, same, whenOn, whoIn } from "./additions.ts";
import { isNote } from "./app-notes.ts";
import { isAssistantNotes, notesOfAssistant, type SharedAssistant } from "./assistants.ts";
import { connection } from "./littledb.ts";
import { access, type Owner } from "./memory-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { titled } from "./tags.ts";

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

/** The skills of one owner, and whether this person may change them. */
export type SkillPart = { owner: Owner; skills: Skill[]; change: boolean };

/** What a person writes. Without `when` it holds in every chat. */
export type Written = { title: string; when?: string; what: string };

/** Everything that this person's chats go by, and what waits for a yes. */
export const skillsPage = (person: Person, wanted?: string) => whenOn(() => partsFor(person, wanted, (owner, theirs, given, names): SkillPart => ({
  owner, change: access(person, owner) === "forget",
  skills: [
    ...theirs.filter(isSkill).map(each => skillOf(each, names)).sort((a, b) => b.changedAt.localeCompare(a.changedAt)),
    ...given.filter(isSkill).map(each => ({ ...skillOf(each, names), fixed: true })),
  ],
})));

// What people say about an app is on the Apps page, beside the app.
const isSkill = (each: Addition) => (each.kind === "rule" || each.kind === "skill") && !isNote(each);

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
  if (addition.kind !== "rule" && addition.kind !== "skill") throw new Refused(404, "This skill is not here any more.");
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
