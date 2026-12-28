import { z } from "zod";
import { read, signedIn } from "../../../../lib/guard.ts";
import { shareWorkflow } from "../../../../lib/littledb.ts";
import { sharings } from "../../../../lib/roles.ts";
import { otherAgents } from "../../../../lib/workflows.ts";

const change = z.object({
  sharing: z.enum(sharings),
  agents: z.array(z.string().refine(name => otherAgents.some(agent => agent.name === name), "This app doesn't know this agent.")),
});

/** Says who can run a workflow. LittleDB takes this only from the app itself, so a page can't share with others. */
export const PATCH = signedIn<{ name: string }>(async (request, person, { name }) => {
  const { sharing, agents } = await read(request, change);
  await shareWorkflow(person, name, sharing, agents);
  return new Response(null, { status: 204 });
});
