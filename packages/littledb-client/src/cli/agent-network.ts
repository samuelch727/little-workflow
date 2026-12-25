import { z } from "zod";
import { CliError, type Flags } from "./auth.js";

export const agentNetworkUsage = "network <agent> [--branch <b>] [--json]";

const auth = z.union([
  z.object({ bearer: z.string() }),
  z.object({ basic: z.string(), username: z.string() }),
  z.object({ header: z.string(), secret: z.string() }),
]);
const reply = z.object({
  deployment: z.object({ number: z.number(), branch: z.string() }),
  restricted: z.boolean(),
  hosts: z.array(z.object({ host: z.string(), auth: auth.optional(), readOnly: z.boolean().optional() })),
  /** What people allowed for code that LittleDB changed. An older service doesn't say. */
  allowed: z.array(z.string()).optional(),
  withheld: z.array(z.string()),
  refused: z.array(z.object({ kind: z.string(), name: z.string(), reason: z.string(), count: z.number(), lastAt: z.string() })),
});

const sent = (value: z.infer<typeof auth>) =>
  "bearer" in value ? `${value.bearer} as a bearer token` : "basic" in value ? `${value.basic} as a password` : `${value.secret} in ${value.header}`;

/** What an agent's own code may reach, and what it asked for in vain while it ran without its keys. For code that runs
 * with its keys, that is what LittleDB's changes to it asked for. */
export async function showAgentNetwork(agent: string | undefined, flags: Flags, read: (path: string) => Promise<unknown>, out: (line: string) => void) {
  const unknown = Object.keys(flags).find(flag => !["branch", "json", "url", "key", "project", "verbose"].includes(flag));
  if (agent === undefined || unknown !== undefined) throw new CliError(`Usage: littledb ${agentNetworkUsage}`);
  const query = flags.branch === undefined ? "" : `?branch=${encodeURIComponent(flags.branch)}`;
  const network = reply.safeParse(await read(`/agents/${encodeURIComponent(agent)}/network${query}`));
  if (!network.success) throw new CliError("LittleDB returned an invalid answer about the agent's network.");
  const { deployment, restricted, hosts, allowed = [], withheld, refused } = network.data;
  if (flags.json !== undefined) return out(JSON.stringify(network.data, null, 2));
  out(`${agent} v${deployment.number} on ${deployment.branch}: ${restricted
    ? "its code has no keys and reaches only the hosts below."
    : "its code has its keys and reaches any host. The hosts below apply once LittleDB's reviewer changes the code."}`);
  out(hosts.length ? "Hosts in agent.ts:" : "No hosts in agent.ts (export const network).");
  for (const host of hosts) {
    out(`  ${[host.host, ...(host.auth ? [`gets ${sent(host.auth)}`] : []), ...(host.readOnly ? ["read-only"] : [])].join(", ")}`);
  }
  if (allowed.length) out(`Code that LittleDB changed may also: ${allowed.join("; ")}`);
  if (withheld.length) out(`Secrets that no host gets: ${withheld.join(", ")}`);
  if (!restricted && !refused.length) return out(`To see what the code needs, deploy it to a branch: littledb deploy --branch <branch> --restricted`);
  out(!refused.length ? "Nothing was refused so far." : restricted ? "Refused:" : "Refused to code that LittleDB changed:");
  for (const row of refused) {
    out(`  ${row.name} (${row.count === 1 ? "once" : `${row.count} times`}, last ${row.lastAt.slice(0, 16).replace("T", " ")}): ${row.reason}`);
  }
  if (refused.some(({ kind }) => kind === "host")) out(`A host that gets a secret: export const network = { hosts: [{ host: "api.example.com", auth: { bearer: "SECRET_NAME" } }] };`);
}
