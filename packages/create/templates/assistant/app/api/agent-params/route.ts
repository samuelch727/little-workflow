import { paramsRefreshRoute } from "@little-stack/littledb/agents/server";
import { signAppToken } from "../../../lib/app-token.ts";
import { connection, helperAccess } from "../../../lib/littledb.ts";
import { activePerson } from "../../../lib/people.ts";

/**
 * Gives LittleDB a person's params when no page of theirs is open: when a trigger starts a turn, or when their key
 * to `app/api/mcp` has ended. LittleDB signs the question, and calls this route only once you give it the address.
 * The README has the command.
 */
export async function POST(request: Request) {
  return paramsRefreshRoute(connection()?.secret ?? [], async ({ user }) => {
    // Nothing for a person who can't use the app now. Their time zone is known only while a page is open.
    const person = activePerson(user);
    return person ? { params: { appToken: signAppToken(person.id), helpers: await helperAccess(person) }, expiresInSeconds: 300 } : null;
  })(request);
}
