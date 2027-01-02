import { z } from "zod";
import { callApp } from "../../../../../lib/built-apps/call.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";

type Params = { id: string };

/** What `call_app` does. The page adds `allowed`, the id of the card, once the person allowed what it showed them. The assistant never can. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const asked = await read(request, z.object({ call: z.string(), input: z.record(z.string(), z.unknown()).optional(), allowed: z.string().optional() }));
  return Response.json(await callApp(person, { app: id, ...asked }));
});
