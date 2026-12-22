import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, safeMessage, savedGatewayKeyConnection } from "./auth.js";
import { configuredFetch } from "./service-api.js";

export const gatewayKeysUsage = [
  "gateway-keys create --label <name> [--project <slug>]",
  "gateway-keys list [--project <slug>]",
  "gateway-keys revoke <id> [--project <slug>]",
];

const usage = `Usage:\n${gatewayKeysUsage.map(line => `  littledb ${line}`).join("\n")}`;
const id = /^gkey_[a-z0-9]{16}$/;
const metadata = z.object({ id: z.string().regex(id), label: z.string(), createdAt: z.iso.datetime() });
const createdKey = metadata.extend({ key: z.string().regex(/^ldbgk_[a-z0-9]{32}$/) });
const listedKeys = z.object({ keys: z.array(metadata) });
const revokedKey = z.object({ ok: z.literal(true) });

export async function runGatewayKeys(argv: string[], out: (line: string) => void): Promise<void> {
  const [command, ...args] = argv;
  if (command === undefined || argv.includes("--help")) return out(usage);
  const create = command === "create", list = command === "list", revoke = command === "revoke";
  if (!create && !list && !revoke) throw new CliError(usage);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, tokens: true, options: {
      project: { type: "string" }, label: { type: "string" },
    } });
  } catch { throw new CliError(usage); }
  const { values, positionals, tokens } = parsed;
  if (tokens.filter(token => token.kind === "option").length !== Object.keys(values).length) throw new CliError(usage);
  const label = values.label?.trim();
  const keyId = positionals[0];
  if ((create ? !label || label.length > 100 : label !== undefined) || positionals.length !== (revoke ? 1 : 0) ||
      (revoke && !id.test(keyId ?? ""))) throw new CliError(usage);

  const connection = await savedGatewayKeyConnection(values.project);
  const response = await configuredFetch(connection, create ? "POST" : list ? "GET" : "DELETE",
    revoke ? `/gateway-keys/${keyId}` : "/gateway-keys", create ? JSON.stringify({ label }) : undefined,
    create ? { "content-type": "application/json" } : {}, "error");
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? " Sign in with browser approval using littledb login and check your deploy access." : "";
    throw new CliError(`Gateway keys request failed (HTTP ${response.status}).${hint}`);
  }
  const body: unknown = await response.json().catch(() => null);
  if (create) {
    const result = createdKey.safeParse(body);
    if (!result.success || response.status !== 201) throw new CliError("Could not confirm gateway key creation. Check the key list before retrying.");
    out(`Gateway URL ${connection.url}/v1/gateway\nKey ID ${result.data.id}\nKey ${result.data.key}`);
  } else if (list) {
    const result = listedKeys.safeParse(body);
    if (!result.success) throw new CliError("LittleDB returned an invalid gateway key list.");
    for (const item of result.data.keys) out(`${item.id}\t${item.createdAt}\t${safeMessage(JSON.stringify(item.label))}`);
    if (result.data.keys.length === 0) out("No gateway keys.");
  } else {
    if (!revokedKey.safeParse(body).success) throw new CliError("Could not confirm gateway key revocation. Check the key list before retrying.");
    out(`Revoked ${keyId}.`);
  }
}
