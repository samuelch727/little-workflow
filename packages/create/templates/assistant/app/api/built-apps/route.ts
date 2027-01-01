import { z } from "zod";
import { buildDraft } from "../../../agents/assistant/built-apps.ts";
import { appsToShow, build, mayBuild } from "../../../lib/built-apps/apps.ts";
import { Inside } from "../../../lib/built-apps/outside.ts";
import { signedIn } from "../../../lib/guard.ts";
import { Refused } from "../../../lib/refused.ts";

/** The apps that people here built, as far as this person has them. */
export const GET = signedIn(async (_request, person) => Response.json({ apps: appsToShow(person), builds: mayBuild(person) }));

const asked = buildDraft.extend({ text: z.string().optional(), allowed: z.array(z.string()).optional() });

/** What `build_app` does. `text` is a file that the person gave. `allowed` has the addresses inside the network that an admin allowed with a click, after this asked for each. */
export const POST = signedIn(async (request, person) => {
  const given = asked.safeParse(await request.json().catch(() => undefined));
  // The assistant repairs what it wrote, so it hears where each mistake is.
  if (!given.success) throw new Refused(400, given.error.issues.slice(0, 5).map(({ path, message }) => `${path.join(".") || "The input"}: ${message}`).join("\n"));
  const { text, allowed, ...draft } = given.data;
  const site = process.env.BETTER_AUTH_URL ? new URL(process.env.BETTER_AUTH_URL).origin : request.headers.get("origin")!;
  try {
    return Response.json(await build(person, { ...draft, text }, site, allowed));
  } catch (error) {
    if (error instanceof Inside) return Response.json({ asks: { inside: error.host } });
    throw error;
  }
});
