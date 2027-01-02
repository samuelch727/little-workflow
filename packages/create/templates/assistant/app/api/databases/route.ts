import { describeDatabases } from "../../../lib/databases.ts";
import { signedIn } from "../../../lib/guard.ts";

/** The databases that this person may read, for their assistant. `?database=` is for one, by its id or its name. */
export const GET = signedIn(async (request, person) => Response.json(await describeDatabases(person, new URL(request.url).searchParams.get("database") ?? undefined)));
