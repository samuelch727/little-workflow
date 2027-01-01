import { additions, ask, by, whenOn } from "./additions.ts";
import { askedBy, assistantOf, notesOfAssistant } from "./assistants.ts";
import { appsFor } from "./built-apps/apps.ts";
import { groupOf, groupUser } from "./groups.ts";
import { groupsOf } from "./littledb.ts";
import type { Person } from "./people.ts";
import { titled } from "./tags.ts";

/** An app that a person can name in a message, such as @Calendar, and the assistant goes there first. */
export type AppTag = { id: string; name: string; /** Its name as the assistant calls it, such as `hr-app`. */ server: string; /** It still needs a sign-in, which the assistant then offers. */ signIn?: true };

/** The chat that somebody writes in: their own assistant's, a shared one's, or a group's. */
export type Writing = { assistant?: string; group?: string };

/** The apps that an assistant can use in this chat, by name. */
export async function appTags(person: Person, { assistant, group }: Writing): Promise<AppTag[]> {
  const asks = group === undefined ? [by(person, assistant === undefined ? undefined : notesOfAssistant(assistantOf(person, assistant)))]
    // LittleDB sees a group as a user of its own. Nobody can sign in for it, so only what needs no sign-in of one person works there.
    : groupOf(person, group).assistants.map(({ id }) => ({ user: groupUser(group), groups: groupsOf(notesOfAssistant(askedBy(person, id)!.assistant)) }));
  const lists = await whenOn(() => Promise.all(asks.map(asker => ask(() => additions().list({ by: asker, kind: "server" }), "app")))) ?? [];
  const tags = new Map<string, AppTag>();
  for (const app of lists.flat()) {
    if (app.kind !== "server" || app.problem) continue;
    const ready = app.signIn === "none" || app.connected === true;
    // One sign-in for everyone is an admin's to make, so until then nobody can use it.
    if (!ready && (group !== undefined || app.signIn === "shared" && !app.who.person)) continue;
    tags.set(app.id, { id: app.id, name: app.title ?? titled(app.name), server: app.name, ...!ready && { signIn: true } });
  }
  // What people built here. Nobody can sign in to one for a group.
  if (group === undefined) for (const { id, title } of appsFor(person)) tags.set(id, { id, name: title, server: id });
  return [...tags.values()].sort((a, b) => a.name.localeCompare(b.name));
}
