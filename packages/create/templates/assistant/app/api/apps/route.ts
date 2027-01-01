import { appTags } from "../../../lib/app-tags.ts";
import { addApp } from "../../../lib/apps.ts";
import { appForm } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** The apps that this person can tag in a chat, `?assistant=` or `?group=`. */
export const GET = signedIn(async (request, person) => {
  const where = new URL(request.url).searchParams;
  return Response.json({ apps: await appTags(person, { assistant: where.get("assistant") ?? undefined, group: where.get("group") ?? undefined }) });
});

/** Adds an app for the assistant to use. `lib/apps.ts` says who may do that for others, and LittleDB checks it again. */
export const POST = signedIn(async (request, person) => {
  const { owner, ...app } = await read(request, appForm);
  return Response.json(await addApp(person, owner, app));
});
