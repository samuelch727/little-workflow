import { LittleDBError, type AdditionWho } from "@little-stack/littledb";
import { additions, ask, by, mayChange, whenOn } from "./additions.ts";
import { access, type Owner } from "./memory-access.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";

// After some runs of a workflow, LittleDB's review can suggest a better version of it. It tries that one on the earlier
// conversations first, and a person says yes or no here.

export type BetterVersion = {
  id: string;
  /** The workflow that it improves, and the version of it that was read. After a change of the workflow it doesn't fit any more. */
  workflow: string; from: string;
  /** What gets better, in words. */
  changes: string[];
  description: string; rules?: string; tools: string[];
  /** Everyone who can run the workflow gets it, and not only this person. */
  forOthers: boolean;
};

/** An earlier conversation that was answered again with the better version. Without `after` it has not finished, or it failed. */
export type Tried = { id: string; asked: string; before: string; after?: string; state: "running" | "done" | "failed" };
export type Tries = { learnedFrom: number; tries: Tried[] };

const ownerOf = ({ person, team }: AdditionWho): Owner => person ? { kind: "person", id: person } : team ? { kind: "team", id: team } : { kind: "company" };

/** The better versions that wait for this person's yes. Null while the assistant runs on this computer. */
export const betterVersions = (person: Person) => whenOn(async () => {
  const asker = by(person);
  const all = await additions().list({ by: asker, kind: "workflow", state: "proposed" }).catch(error => {
    // A LittleDB from before January 2027 doesn't know them.
    if (error instanceof LittleDBError && error.status === 400) return [];
    throw error;
  });
  const waiting = all.filter(({ who }) => access(person, ownerOf(who)) === "forget");
  return await Promise.all(waiting.map(({ id }) => better(person, id)));
});

async function better(person: Person, id: string): Promise<BetterVersion> {
  const { addition } = await ask(() => additions().get(id, { by: by(person) }), "workflow");
  if (addition.kind !== "workflow" || addition.state !== "proposed") throw new Refused(404, "This better version is not here any more.");
  mayChange(person, ownerOf(addition.who));
  const { handle, from, changes, description, policy, tools } = addition.workflow;
  return { id, workflow: handle, from, changes, description, ...policy && { rules: policy }, tools, forOthers: !addition.who.person };
}

/** What it answers in this person's earlier conversations. LittleDB opens them only for a version that is this person's alone. */
export async function triesOf(person: Person, id: string): Promise<Tries> {
  const { runs, tries } = await ask(() => additions().tries(id, { by: by(person) }), "workflow");
  return {
    learnedFrom: runs,
    tries: tries.map(({ id, status, asked, before, after }) => ({
      id, asked: textOf(asked), before: textOf(before), ...status === "done" && { after: textOf(after) },
      state: status === "done" ? "done" : status === "failed" || status === "canceled" ? "failed" : "running",
    })),
  };
}

const textOf = (value: unknown) => typeof value === "string" ? value : value === null || value === undefined ? "" : JSON.stringify(value);

/** The workflow becomes the better version from the next message on, or it stays as it is. */
export async function decide(person: Person, id: string, use: boolean) {
  await better(person, id);
  await ask(() => additions()[use ? "approve" : "remove"](id, { by: by(person) }), "workflow");
}
