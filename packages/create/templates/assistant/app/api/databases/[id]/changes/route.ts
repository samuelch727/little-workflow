import { z } from "zod";
import { databaseChange } from "../../../../../agents/assistant/databases.ts";
import { allowChange, tryChange } from "../../../../../lib/databases.ts";
import { timeZone } from "../../../../../lib/fields.ts";
import { parse, read, signedIn } from "../../../../../lib/guard.ts";

const wanted = databaseChange.omit({ database: true }).extend({ timeZone: timeZone.optional() });

/** What a change of the assistant would do. Once the person allowed it, the page sends only the `allow` from that answer, and it is done. */
export const POST = signedIn<{ id: string }>(async (request, person, { id }) => {
  const asks = await read(request, z.looseObject({ allow: z.string().optional() }));
  if (asks.allow !== undefined) return Response.json({ saved: true, ...await allowChange(person, asks.allow) });
  const { timeZone: zone, ...change } = parse(wanted, asks);
  return Response.json(await tryChange(person, id, change, zone));
});
