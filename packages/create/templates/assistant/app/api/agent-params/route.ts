import { paramsRefreshRoute } from "@little-stack/littledb/agents/server";
import { assistantIn } from "../../../agents/assistant/shared.ts";
import { signAppToken } from "../../../lib/app-token.ts";
import { assistantsOf, knownBy, roleOf, writersInstead } from "../../../lib/assistants.ts";
import { company } from "../../../lib/brand.ts";
import { yourApps } from "../../../lib/built-apps/apps.ts";
import { connection, helperAccess } from "../../../lib/littledb.ts";
import { activePerson } from "../../../lib/people.ts";
import { whoOf } from "../../../lib/who.ts";

/**
 * Gives LittleDB a person's params when no page of theirs is open: when a trigger starts a turn, or when their key
 * to `app/api/mcp` has ended. LittleDB signs the question, and calls this route only once you give it the address.
 * The README has the command.
 */
export async function POST(request: Request) {
  return paramsRefreshRoute(connection()?.secret ?? [], async ({ user, chatId, reason }) => {
    // Nothing for a person who can't use the app now, or doesn't have this assistant any more.
    const person = activePerson(user);
    if (!person) return null;
    const id = assistantIn(chatId);
    const assistant = assistantsOf(person).find(each => each.id === id);
    if (id !== undefined && !assistant) return null;
    const apps = yourApps(person);
    // A turn that a trigger starts can't open shared notes, so what a shared assistant knows goes along.
    const knows = assistant && reason === "turn-start" ? await knownBy(person, assistant, apps) : undefined;
    // Their time zone is known only while a page is open.
    return { params: { company, who: whoOf(person), appToken: signAppToken(person.id), helpers: await helperAccess(person, { assistant }, knows ? undefined : apps), shared: assistant && roleOf(assistant, knows), writers: writersInstead(person, assistant), apps }, expiresInSeconds: 300 };
  })(request);
}
