import { addApp } from "../../../lib/apps.ts";
import { appForm } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";

/** Adds an app for the assistant to use. `lib/apps.ts` says who may do that for others, and LittleDB checks it again. */
export const POST = signedIn(async (request, person) => {
  const { owner, ...app } = await read(request, appForm);
  return Response.json(await addApp(person, owner, app));
});
