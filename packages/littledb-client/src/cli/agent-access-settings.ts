import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CliError, type Flags } from "./auth.js";
import { ApiError } from "./service-api.js";

export const agentAccessFlags = ["users", "allowed-origins", "limits", "save-automatic-requests"] as const;
export const agentAccessUsage = "settings set <agent> [--users signed|anonymous] [--allowed-origins <json>] [--limits <json>] [--save-automatic-requests on|off] [--project <slug>]";

const users = z.enum(["signed", "anonymous"]);
const origins = z.array(z.string().max(2000)).max(100);
const positiveInteger = z.int().positive();
// The LittleDB project REST API accepts these six limits. The managed agents service can also
// report a compute limit, which the project settings PATCH does not accept.
const limits = {
  turnsPerUserPerMinute: positiveInteger.optional(),
  turnsPerUserPerDay: positiveInteger.optional(),
  newUsersPerAddressPerHour: positiveInteger.optional(),
  turnsPerConnectionPerMinute: positiveInteger.optional(),
  maxTurnSeconds: positiveInteger.max(900).optional(),
  maxSteps: positiveInteger.optional(),
};
const readableSettings = z.object({
  users: users.optional(),
  saveAutomaticRequests: z.boolean().optional(),
  allowedOrigins: origins.optional(),
  limits: z.object({ ...limits, computeSecondsPerUserPerDay: z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).nullable().optional(),
});
const writableOrigins = origins.refine(entries => entries.every(entry => {
  if (entry === "*") return true;
  const url = URL.parse(entry);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.origin === entry;
}));
const writableLimits = z.strictObject({ ...limits, maxSteps: limits.maxSteps.nullable() }).refine(value => Object.keys(value).length > 0);
type Patch = {
  users?: z.infer<typeof users>;
  saveAutomaticRequests?: boolean;
  allowedOrigins?: z.infer<typeof writableOrigins>;
  limits?: z.infer<typeof writableLimits>;
};

function readJson<T extends z.ZodType>(schema: T, input: string, error: string): z.output<T> {
  try {
    const parsed: unknown = JSON.parse(input, (key, value) => {
      if (key === "__proto__") throw new Error();
      return value;
    });
    return schema.parse(parsed);
  } catch {
    throw new CliError(error);
  }
}

export function agentAccessPatch(flags: Flags): Patch {
  const patch: Patch = {};
  const automaticRequests = flags["save-automatic-requests"];
  if (automaticRequests !== undefined) {
    if (automaticRequests !== "on" && automaticRequests !== "off") throw new CliError("Use --save-automatic-requests on or off.");
    patch.saveAutomaticRequests = automaticRequests === "on";
  }
  if (flags.users !== undefined) {
    const result = users.safeParse(flags.users);
    if (!result.success) throw new CliError("Use --users signed or --users anonymous.");
    patch.users = result.data;
  }
  if (flags["allowed-origins"] !== undefined) {
    patch.allowedOrigins = readJson(writableOrigins, flags["allowed-origins"],
      "--allowed-origins needs a JSON array of up to 100 HTTP/HTTPS origins or '*'.");
  }
  if (flags.limits !== undefined) {
    patch.limits = readJson(writableLimits, flags.limits, "--limits needs a JSON object with supported positive integer limits or null to clear maxSteps.");
  }
  return patch;
}

export function agentAccessView(value: unknown, agent?: string) {
  if (value === undefined) return {};
  const result = readableSettings.extend({ name: agent === undefined ? z.unknown().optional() : z.literal(agent) }).safeParse(value);
  if (!result.success) throw new CliError("LittleDB returned invalid agent access settings.");
  const { name: _, ...settings } = result.data;
  return settings;
}

const unconfirmed = "LittleDB did not confirm the production agent settings. Check the current settings before retrying.";

export function confirmAgentAccess(value: unknown, patch: Patch) {
  const reply = z.object({ settings: readableSettings }).safeParse(value);
  if (!reply.success) throw new CliError(unconfirmed);
  const { settings } = reply.data;
  if ((patch.users !== undefined && settings.users !== patch.users) ||
      (patch.saveAutomaticRequests !== undefined && settings.saveAutomaticRequests !== patch.saveAutomaticRequests) ||
      (patch.allowedOrigins !== undefined && !isDeepStrictEqual(settings.allowedOrigins, patch.allowedOrigins)) ||
      (patch.limits !== undefined && !Object.entries(patch.limits).every(([name, amount]) =>
        settings.limits?.[name as keyof typeof patch.limits] === (amount ?? undefined)))) {
    throw new CliError(unconfirmed);
  }
}

export async function agentSettingsRequest<T>(request: () => Promise<T>, write = false): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof ApiError) {
      const hint = write && error.status === 403 ? " Check that your credential has project write permission."
        : write && (error.status >= 500 || (error.status >= 200 && error.status < 300)) ? ` ${unconfirmed}` : "";
      throw new CliError(`LittleDB returned HTTP ${error.status}.${hint}`);
    }
    if (error instanceof CliError) throw error;
    throw new CliError(write ? unconfirmed : "Could not read the LittleDB agent settings.");
  }
}
