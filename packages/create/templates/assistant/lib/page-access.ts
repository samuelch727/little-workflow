import { and, eq, or } from "drizzle-orm";
import type { Person } from "./people.ts";
import { page, user, type document } from "./schema.ts";

/** Somebody who looks at pages and documents. */
export type Viewer = Pick<Person, "id" | "team">;

/** A person opens their own pages, and what was shared with their team or with everyone. Documents have the same rule. Join `user` as the owner. */
export const mayOpen = ({ id, team }: Viewer, { owner, sharing }: typeof page | typeof document = page) => or(eq(owner, id), eq(sharing, "all"), and(eq(sharing, "team"), eq(user.team, team)));
