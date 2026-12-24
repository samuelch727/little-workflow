import { signedIn } from "../../../../lib/guard.ts";
import { localAgent } from "../../../../lib/local-agent.ts";

const handler = signedIn<{ path: string[] }>((request, person, { path }) => localAgent(request, person, path));
export { handler as DELETE, handler as GET, handler as POST };
