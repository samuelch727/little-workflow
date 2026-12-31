import { z } from "zod";
import { owner, skillForm } from "../../../../lib/fields.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";
import { changeSkill, readSkill, removeSkill, useSkill } from "../../../../lib/skills.ts";

type Params = { id: string };

/** What it says. The address names whose it is. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const whose = owner.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!whose.success) throw new Refused(404, "This skill is not here any more.");
  return Response.json(await readSkill(person, whose.data, id));
});

/** Changes it, also who gets it, or says yes to one that was learned. */
export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const change = await read(request, z.union([z.object({ owner, use: z.literal(true) }), skillForm.extend({ owner, to: owner })]));
  if ("use" in change) await useSkill(person, change.owner, id);
  else {
    const { owner: whose, to, ...written } = change;
    await changeSkill(person, whose, id, to, written);
  }
  return Response.json({});
});

export const DELETE = signedIn<Params>(async (request, person, { id }) => {
  const { owner: whose } = await read(request, z.object({ owner }));
  await removeSkill(person, whose, id);
  return Response.json({});
});
