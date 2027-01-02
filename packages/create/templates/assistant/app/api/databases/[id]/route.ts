import { z } from "zod";
import { changeDetails, deleteDatabase, goBack } from "../../../../lib/databases.ts";
import { shared } from "../../../../lib/fields.ts";
import { read, signedIn } from "../../../../lib/guard.ts";

type Params = { id: string };

/** Its name, who can read or change it, and a way back to an earlier copy. */
export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const change = await read(request, z.union([z.object({ goBack: z.string() }), z.object({ name: z.string().trim().min(1, "Give it a name.").max(100, "This name is too long."), shared, open: z.boolean() }).partial()]));
  return Response.json("goBack" in change ? await goBack(person, id, change.goBack) : changeDetails(person, id, change));
});

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  await deleteDatabase(person, id);
  return new Response(null, { status: 204 });
});
