import { z } from "zod";
import { CliError } from "./auth.js";

const after = z.object({
  state: z.enum(["running", "none", "kept", "yours", "set_aside", "dropped"]),
  files: z.array(z.string()),
  proposal: z.object({ id: z.string(), title: z.string() }).nullable(),
});
/** LittleDB goes on by itself after this, and running the command again shows the result. */
const LOOKS = 90;

/**
 * A deploy to production met a change that LittleDB made to the agent's code. Ask what became of it, or drop it with
 * `exact`.
 */
export async function codeChangeAfterDeploy(send: (method: string, path: string, body?: unknown) => Promise<unknown>,
  { agent, deployment, exact }: { agent: string; deployment: string; exact: boolean }, out: (line: string) => void): Promise<void> {
  const path = `/agents/${encodeURIComponent(agent)}/deployed`;
  await send("POST", path, { deployment, ...(exact && { exact }) });
  for (let look = 0; look < LOOKS; look++) {
    if (look) await new Promise(resolve => setTimeout(resolve, 2000));
    const answer = after.safeParse(await send("GET", path));
    if (!answer.success) throw new CliError("LittleDB returned an invalid answer about its change to the code.");
    const { state, files, proposal } = answer.data;
    const change = files.length ? `LittleDB's change to ${files.join(", ")}` : "LittleDB's change to the code";
    if (state === "running") continue;
    if (state === "kept") out(`  ${change} works with your new code and stays live.`);
    if (state === "yours") out(`  Your code now has ${change} itself.`);
    if (state === "dropped") out(`  ${change} is gone. Only your code runs.`);
    if (state === "set_aside") {
      out(files.length ? `  You changed ${files.join(", ")} after LittleDB did, so your version is live.` : `  ${change} doesn't work with your new code, so only your code runs.`);
      if (proposal) out(`  LittleDB offers its change again on your new code: littledb review proposal ${proposal.id}`);
    }
    return;
  }
  out("  LittleDB is still putting its change on your new code. Until then the code from before runs. Deploy again to see the result.");
}
