import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { apiUrl, requestApi } from "./api.js";
import { CliError, type memoryApiConnection } from "./auth.js";

const roleName = z.string().regex(NAME_PATTERN);
const level = z.enum(["none", "read", "suggest", "write"]);
type Level = z.infer<typeof level>;
const roles = z.array(roleName).refine(names => new Set(names).size === names.length);

export function readRoleList(value: string): string[] {
  const parsed = roles.safeParse(value.split(","));
  if (!parsed.success) throw new CliError("Supply distinct comma-separated roles matching [a-z0-9][a-z0-9._-]{0,62}.");
  return parsed.data;
}

export function connectionMemoryRoles(value: unknown): string[] | null {
  // The service omits a cleared override. An empty array fixes the connection to zero roles.
  if (value === undefined || value === null) return null;
  const parsed = roles.safeParse(value);
  if (!parsed.success) throw new CliError("The service returned invalid connection memory roles.");
  return parsed.data;
}

export function confirmMemoryRoles(value: unknown, requested: string[]) {
  const parsed = roles.safeParse(value);
  const expected = new Set(requested);
  if (!parsed.success || parsed.data.length !== expected.size || parsed.data.some(name => !expected.has(name))) {
    throw new CliError("The service did not confirm the requested connection memory roles.");
  }
}

// PATCH replaces the whole table. Never guess defaults or discard unfamiliar access fields.
const table = z.strictObject({
  roles: z.array(z.strictObject({ role: roleName, level })),
  signedIn: level,
  anyone: level,
}).refine(access => new Set(access.roles.map(row => row.role)).size === access.roles.length);
const layerView = z.object({ layer: z.object({
  id: z.string(), personal: z.boolean(), access: table, legacySdk: z.boolean().optional(),
}) });

function readLayer(json: string | undefined, id: string) {
  const parsed = layerView.safeParse(json === undefined ? undefined : JSON.parse(json));
  if (!parsed.success || parsed.data.layer.id !== id) {
    throw new CliError("LittleDB did not return a valid access table for this layer.");
  }
  return parsed.data.layer;
}

function readLevel(value: string): Level {
  const parsed = level.safeParse(value);
  if (!parsed.success) throw new CliError("Use none, read, suggest or write for each access level.");
  return parsed.data;
}

export function accessEdits(set: string[], remove: string[], signedIn?: string, anyone?: string) {
  const changes = new Map<string, Level | null>();
  function change(role: string, value: Level | null) {
    if (!NAME_PATTERN.test(role) || changes.has(role)) {
      throw new CliError("Use each role only once. Role names must match [a-z0-9][a-z0-9._-]{0,62}.");
    }
    changes.set(role, value);
  }
  for (const entry of set) {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new CliError("Use --role name=level.");
    change(entry.slice(0, equals), readLevel(entry.slice(equals + 1)));
  }
  for (const role of remove) change(role, null);
  return {
    changes,
    signedIn: signedIn === undefined ? undefined : readLevel(signedIn),
    anyone: anyone === undefined ? undefined : readLevel(anyone),
  };
}

export type LayerAccessCommand = { id: string; edits?: ReturnType<typeof accessEdits> };

export async function layerAccess(
  connection: Awaited<ReturnType<typeof memoryApiConnection>>,
  { id, edits }: LayerAccessCommand,
  notice: (line: string) => void,
): Promise<string> {
  const target = apiUrl(connection.url, `/v1/memory/layers/${id}`);
  const layer = readLayer(await requestApi(connection, "GET", target), id);
  if (!edits) return JSON.stringify({ layer });

  const rows = new Map(layer.access.roles.map(({ role, level }) => [role, level]));
  for (const [role, value] of edits.changes) {
    if (value === null) rows.delete(role);
    else rows.set(role, value);
  }
  const access = {
    roles: Array.from(rows, ([role, level]) => ({ role, level })),
    signedIn: edits.signedIn ?? layer.access.signedIn,
    anyone: edits.anyone ?? layer.access.anyone,
  };
  if (layer.personal && (access.signedIn === "suggest" || access.anyone === "suggest" ||
    access.roles.some(row => row.level === "suggest"))) {
    throw new CliError("Personal layers cannot accept suggestions.");
  }
  const matches = (other: z.infer<typeof table>) =>
    access.signedIn === other.signedIn && access.anyone === other.anyone && rows.size === other.roles.length &&
    other.roles.every(({ role, level }) => rows.get(role) === level);
  // Even an unchanged PATCH can switch a legacy SDK mount to table-based access.
  if (matches(layer.access)) return JSON.stringify({ layer });
  if (layer.legacySdk) notice("Editing this table also applies it to direct SDK mounts of this layer.");
  const updated = readLayer(await requestApi(connection, "PATCH", target, JSON.stringify({ access })), id);
  if (updated.personal !== layer.personal || !matches(updated.access)) {
    throw new CliError("LittleDB did not confirm the requested access table.");
  }
  return JSON.stringify({ layer: updated });
}

// Review can return full edits and chat details. A CLI listing needs only the summary.
const summary = z.object({
  id: z.string(), status: z.literal("waiting"), updatedAt: z.string(),
  space: z.object({ id: z.string(), slug: z.string(), layer: z.enum(["user", "org"]) }),
});
const waiting = z.object({ changes: z.array(z.union([
  summary.extend({ locked: z.literal(true) }),
  summary.extend({ locked: z.literal(false).optional(), origin: z.string().optional(), level: level.optional(), roles: roles.optional() }),
])) });

export function waitingChanges(json: string): string {
  const parsed = waiting.safeParse(JSON.parse(json));
  if (!parsed.success) throw new CliError("LittleDB did not return a list of waiting changes.");
  return JSON.stringify(parsed.data);
}
