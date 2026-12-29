import { groupForm } from "../../../lib/fields.ts";
import { groupOf, makeGroup } from "../../../lib/groups.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** Anyone can make a group chat. To leave that to admins, use `adminOnly` here. */
export const POST = signedIn(async (request, person) => Response.json(groupOf(person, makeGroup(person, await read(request, groupForm)))));
