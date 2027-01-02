import { and, asc, eq, exists, not, or } from "drizzle-orm";
import { db } from "./db.ts";
import type { Person } from "./people.ts";
import { document, page, share, user, type pageStore } from "./schema.ts";

// Each page, document and database has a list of its own of who can open it. The assistant that made it has nothing to do with
// that: people on the list don't get the assistant, its memory or the conversation, and people with the assistant don't get the page.

/** Somebody who looks at pages, documents and databases. */
export type Viewer = Pick<Person, "id" | "team">;

/** Who can open something besides its owner. */
export type Shared = { everyone: boolean; teams: string[]; people: { id: string; name: string }[] };
/** The same as its owner picks it, with the ids of the people. */
export type SharedForm = Omit<Shared, "people"> & { people: string[] };

type Kept = typeof page | typeof document | typeof pageStore;
const nameOf = (kept: Kept) => kept === page ? "page" : kept === document ? "document" : "store";
const listOf = (kept: Kept) => share[nameOf(kept)];

/** A person opens what is their own, what everyone can open, and what was shared with them or with their team. */
export const mayOpen = ({ id, team }: Viewer, kept: Kept = page) => or(eq(kept.owner, id), eq(kept.everyone, true),
  exists(db().select({ id: share.id }).from(share).where(and(eq(listOf(kept), kept.id), or(eq(share.person, id), eq(share.team, team))))));

/** Whether somebody can open it as things are now. For what goes on for longer than one request, since a person can be blocked or go to another team. */
export const mayOpenNow = (person: string, kept: Kept, id: string) => db().select({ id: user.id, team: user.team }).from(user).where(and(eq(user.id, person), not(eq(user.banned, true)))).all()
  .some(viewer => db().select({ id: kept.id }).from(kept).where(and(eq(kept.id, id), mayOpen(viewer, kept))).get() !== undefined);

/** Who else can open it, for its owner, or for `all` who look after it. Anybody else learns only that they have it through their team or everyone. */
export function sharedWith(viewer: Viewer, kept: Kept, { id, owner, everyone }: { id: string; owner: string | null; everyone: boolean }, all = owner === viewer.id): Shared {
  const list = db().select({ team: share.team, id: user.id, name: user.name }).from(share).leftJoin(user, eq(user.id, share.person)).where(eq(listOf(kept), id)).orderBy(asc(share.id)).all();
  return {
    everyone,
    teams: list.flatMap(({ team }) => team !== null && (all || team === viewer.team) ? team : []),
    people: list.flatMap(({ id, name }) => all && id !== null ? { id, name: name! } : []),
  };
}

/** Puts a new list in the place of the one it had. Whoever is not here any more is left out. */
export function shareWith(kept: Kept, { id, owner }: { id: string; owner: string | null }, { everyone, teams, people }: SharedForm) {
  const here = db().select({ id: user.id, team: user.team }).from(user).all();
  const list = [
    ...[...new Set(teams)].filter(team => here.some(each => each.team === team)).map(team => ({ team })),
    ...[...new Set(people)].filter(person => person !== owner && here.some(each => each.id === person)).map(person => ({ person })),
  ].map(who => ({ ...who, [nameOf(kept)]: id }));
  db().transaction(tx => {
    tx.update(kept).set({ everyone }).where(eq(kept.id, id)).run();
    tx.delete(share).where(eq(listOf(kept), id)).run();
    if (list.length) tx.insert(share).values(list).run();
  });
}
