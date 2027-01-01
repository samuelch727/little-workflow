import { betterVersions } from "../../../lib/better-workflows.ts";
import { signedIn } from "../../../lib/guard.ts";

/** The better versions of workflows that wait for this person's yes. */
export const GET = signedIn(async (_request, person) => Response.json(await betterVersions(person) ?? []));
