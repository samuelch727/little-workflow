import { z } from "zod";
import { decide, triesOf } from "../../../../lib/better-workflows.ts";
import { read, signedIn } from "../../../../lib/guard.ts";

type Params = { id: string };

/** What it answers in the person's earlier conversations. */
export const GET = signedIn<Params>(async (_request, person, { id }) => Response.json(await triesOf(person, id)));

/** Uses it, or keeps the workflow as it is. */
export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const { use } = await read(request, z.object({ use: z.boolean() }));
  await decide(person, id, use);
  return Response.json({});
});
