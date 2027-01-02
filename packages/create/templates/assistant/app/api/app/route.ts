import { company } from "../../../lib/brand.ts";
import { mine } from "../../../lib/chats.ts";
import { groupsOf } from "../../../lib/groups.ts";
import { signedIn } from "../../../lib/guard.ts";
import { place } from "../../../lib/littledb.ts";
import { listPages } from "../../../lib/pages.ts";

/** What an app outside the browser begins with. The pages get the same from `app/(app)/layout.tsx`. */
export const GET = signedIn(async (_request, person) => {
  const { id, name, role, team } = person;
  const pages = listPages(person).map(({ id, title, icon, updatedAt, owner }) => ({ id, title, icon, updatedAt, by: owner.me ? undefined : owner.name }));
  return Response.json({ company, place: place(), me: { id, name, role, team }, mine: mine(person), groups: groupsOf(person), pages }, { headers: { "cache-control": "no-store" } });
});
