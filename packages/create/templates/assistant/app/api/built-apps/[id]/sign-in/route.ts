import { z } from "zod";
import { appOf } from "../../../../../lib/built-apps/apps.ts";
import { beginSignIn, signInWith, signOutOf } from "../../../../../lib/built-apps/sign-in.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";

type Params = { id: string };

/** Takes what the person typed, or answers with the address of the app's own sign-in page. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const typed = await read(request, z.object({ key: z.string().trim(), name: z.string().trim(), password: z.string() }).partial());
  const app = appOf(person, id);
  if (!Object.keys(typed).length) return Response.json({ url: beginSignIn(app, person) });
  await signInWith(app, person, typed);
  return Response.json({});
});

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  signOutOf(appOf(person, id), person);
  return Response.json({});
});
