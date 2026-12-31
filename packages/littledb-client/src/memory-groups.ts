import { z } from "zod";
import { sha256Hex } from "./util.js";
import { isLittleDBProblem, LittleDBError, type Transport } from "./http.js";

/** The groups that select a copy, including the layer's own group values. */
export type MemoryGroups = Readonly<Record<string, string>>;

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u)
  .refine(key => !["__proto__", "constructor", "prototype", "person"].includes(key));
const value = z.string().min(1).max(200).refine(text => !!text.trim() && !/[\p{Cc}\ud800-\udfff]/u.test(text));

// Never let JSON serialization or record parsing silently drop a selector.
export const memoryGroups = z.custom<MemoryGroups>(data =>
  !!data && typeof data === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(data)) &&
  Reflect.ownKeys(data).every(key => typeof key === "string" && Object.prototype.propertyIsEnumerable.call(data, key) &&
    key !== "__proto__")).pipe(z.record(name, value));

function rejectLegacySelectors(input: object, allowed?: "agent" | "person") {
  if ("org" in input || "keys" in input || "keyValues" in input || "key" in input || "group" in input ||
    "scope" in input || ("agent" in input && allowed !== "agent") || ("person" in input && allowed !== "person")) {
    throw new TypeError("Select a memory copy with groups.");
  }
}

export function rejectCopySelectors(input: object) {
  rejectLegacySelectors(input);
  if ("groups" in input) throw new TypeError("This operation does not select a memory copy.");
}

export function copyGroups(input: { readonly groups?: MemoryGroups | undefined }, allowed?: "agent" | "person"): MemoryGroups {
  rejectLegacySelectors(input, allowed);
  const { groups = {} } = input;
  const result = memoryGroups.safeParse(groups);
  if (!result.success || "agent" in result.data || "scope" in result.data || result.data.org === "default") {
    throw new TypeError("Supply valid memory groups. Select the person and hosted agent separately.");
  }
  return result.data;
}

/** Keep the old identity only for an explicit, unambiguous org-only selection.
 * In particular, an old implicit org=default cannot identify a new copy. */
export function attachedCachePartition(scope: string, groups: MemoryGroups) {
  const values = Object.keys(groups).sort().map(key => [key, groups[key]]);
  const legacy = values.length === 1 && values[0]![0] === "org" && groups.org !== "default";
  return sha256Hex(JSON.stringify(legacy ? [scope, values] : ["groups", scope, values]));
}

/** An answer names the groups of its copy. Those can be fewer than the chat has, as a layer that is shared across
 * teams names no team, or one of the layer's own. None of them may be another one than was asked for. */
export function groupsAgree(copy: MemoryGroups, asked: MemoryGroups) {
  return Object.entries(copy).every(([name, value]) => !Object.hasOwn(asked, name) || asked[name] === value);
}

export function invalidMemoryResponse(): never {
  throw new LittleDBError("LittleDB returned an unexpected memory response.", 502, "unexpected_response");
}

export function readMemory<T extends z.ZodType>(schema: T, answer: unknown): z.output<T> {
  const result = schema.safeParse(answer);
  if (!result.success) invalidMemoryResponse();
  return result.data;
}

// A layer definition still has keys. A selected copy must use the new shape, even for {}.
export const selectedCopy = z.object({
  groups: memoryGroups, org: z.never().optional(), keyValues: z.never().optional(), keys: z.never().optional(),
});

// Public diagnostics can name missing groups. Never echo arbitrary errors, selector values or example text.
export type MemoryDiagnosticInput = { query?: URLSearchParams; body?: unknown };

export function missingGroups(message: unknown, secrets: readonly string[], input: MemoryDiagnosticInput): message is string {
  if (typeof message !== "string" || message.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(message) ||
    secrets.some(secret => secret && message.includes(secret)) || /\b(?:ldbm|ldb|ldbak|ldbgk)_/u.test(message)) return false;
  if (/^This person's memory is kept apart by groups\. Say which with groups: \S/u.test(message)) return true;
  const parts = /^This layer has one copy for each (.+)\. Say which one, such as (.+)\.$/u.exec(message);
  const names = parts ? parts[1]!.split(" and ") : /^Missing groups?: (.+?)\.?$/u.exec(message)?.[1]?.split(", ");
  if (!names?.every(key => name.safeParse(key).success)) return false;
  if (parts && parts[2] !== names.map(key => `${key}=acme`).join("&")) return false;
  // Some values are also syntactically valid names. Keep reflected inputs private.
  try {
    const body = typeof input.body === "string" ? JSON.parse(input.body) : input.body;
    const queryGroups = JSON.parse(input.query?.get("groups") ?? "{}");
    const values = [input.query?.get("user"), ...Object.values(queryGroups), ...Object.values(body ?? {}),
      ...Object.values(body?.keys ?? {}), ...Object.values(body?.groups ?? {}), ...Object.values(body?.target ?? {}),
      ...Object.values(body?.target?.groups ?? {})];
    return !names.some(key => values.includes(key));
  } catch {
    return false;
  }
}

/** Don't include the query, server details, note content or a network cause in a copy request error. */
export async function memoryRequest(
  transport: Transport, method: "GET" | "PUT" | "DELETE", path: string, body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<unknown> {
  let refusal: string | undefined;
  try {
    return await transport.request(method, path, body, { redirect: "manual", headers }, (status, result) => {
      if (status === 400 && isLittleDBProblem(result) && result.error.code === "bad_request" &&
        missingGroups(result.error.message, [], { query: new URLSearchParams(path.split("?")[1]), body })) refusal = result.error.message;
    });
  } catch (error) {
    if (!(error instanceof LittleDBError)) throw error;
    const { status, code } = error;
    const known = ["invalid_api_key", "bad_request", "not_found", "forbidden", "unauthorized", "network", "timeout", "conflict", "unavailable", "rate_limited"];
    // The transport also redacts the configured credential, including on custom origins.
    const message = refusal && error.message.endsWith(refusal) ? refusal
      : `LittleDB memory request failed${status ? ` (HTTP ${status})` : ""}.`;
    throw new LittleDBError(message, status, known.includes(code) ? code : `http_${status}`,
      undefined, undefined, error.retryAfterSeconds);
  }
}
