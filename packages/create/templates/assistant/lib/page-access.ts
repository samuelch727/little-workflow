import { and, eq, or } from "drizzle-orm";
import type { Person } from "./people.ts";
import { page, user } from "./schema.ts";

/** Somebody who looks at pages. */
export type Viewer = Pick<Person, "id" | "team">;

/** A person opens their own pages, and what was shared with their team or with everyone. Join `user` as the page's owner. */
export const mayOpen = ({ id, team }: Viewer) => or(eq(page.owner, id), eq(page.sharing, "all"), and(eq(page.sharing, "team"), eq(user.team, team)));
