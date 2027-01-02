import { z } from "zod";
import { signIn } from "../../../../agents/assistant/built-apps.ts";
import { changeApp, removeBuiltApp, saveSignIn, shareApp, wholeOf } from "../../../../lib/built-apps/apps.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { sharings } from "../../../../lib/roles.ts";

type Params = { id: string };

/** An app that somebody built. Whoever can change it gets its setup and its log too. */
export const GET = signedIn<Params>(async (_request, person, { id }) => Response.json(wholeOf(person, id)));

const change = z.object({
  title: z.string().trim().min(1, "Give it a name.").max(60), about: z.string().trim().max(300), note: z.string().trim().max(4000),
  calls: z.record(z.string(), z.object({ on: z.boolean(), asks: z.boolean(), alone: z.boolean() }).partial()),
}).partial();

/** What a person changes themselves. The assistant can't get here: how people sign in, with the secrets, and who has it. */
export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const { signIn: way, secret, sharing, ...rest } = await read(request, change.extend({ signIn: signIn.optional(), secret: z.string().trim().optional(), sharing: z.enum(sharings).optional() }));
  if (way) await saveSignIn(person, id, way, secret || undefined);
  if (Object.keys(rest).length) changeApp(person, id, rest);
  if (sharing) shareApp(person, id, sharing);
  return Response.json(wholeOf(person, id));
});

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  removeBuiltApp(person, id);
  return Response.json({});
});
