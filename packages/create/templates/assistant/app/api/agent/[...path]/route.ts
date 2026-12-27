import { personOfAppToken } from "../../../../lib/app-token.ts";
import { answer, signedIn } from "../../../../lib/guard.ts";
import { localAgent } from "../../../../lib/local-agent.ts";
import { activePerson } from "../../../../lib/people.ts";

type Context = { params: Promise<{ path: string[] }> };

const page = signedIn<{ path: string[] }>((request, person, { path }) => localAgent(request, person, path));

/** The person's page calls this, and so does the assistant when it asks a helper. The assistant has the key from `dev.ts`. */
async function handler(request: Request, context: Context) {
  const id = personOfAppToken(request.headers.get("x-little-user") ?? undefined);
  const person = id && activePerson(id);
  return person ? answer(async () => localAgent(request, person, (await context.params).path)) : page(request, context);
}
export { handler as DELETE, handler as GET, handler as PATCH, handler as POST };
