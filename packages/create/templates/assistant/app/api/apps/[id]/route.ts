import { z } from "zod";
import { appState, removeApp } from "../../../../lib/apps.ts";
import { owner } from "../../../../lib/fields.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";

type Params = { id: string };

/** Whether this person's chats can use it. The address names whose it is. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const whose = owner.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!whose.success) throw new Refused(404, "This app is not here any more.");
  return Response.json(await appState(person, whose.data, id));
});

export const DELETE = signedIn<Params>(async (request, person, { id }) => {
  const { owner: whose } = await read(request, z.object({ owner }));
  await removeApp(person, whose, id);
  return Response.json({});
});
