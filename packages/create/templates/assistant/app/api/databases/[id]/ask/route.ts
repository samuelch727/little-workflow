import { z } from "zod";
import { askDatabase } from "../../../../../lib/databases.ts";
import { timeZone } from "../../../../../lib/fields.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";

/** Answers a question of the assistant, in SQL that only reads. */
export const POST = signedIn<{ id: string }>(async (request, person, { id }) =>
  Response.json(await askDatabase(person, id, await read(request, z.object({ sql: z.string(), excel: z.string().trim().min(1).max(200).optional(), timeZone: timeZone.optional() })))));
