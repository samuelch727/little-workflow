import {
  CompleteRunSchema, FeedbackRequestSchema, OutcomeRequestSchema, ScoreSchema, SpanSchema, TraceSchema,
  type CompleteRun, type FeedbackRequest, type OutcomeRequest, type ScoreInput, type SpanInput, type TraceInput,
} from "./contract.js";

export type RedactItem =
  | { readonly kind: "trace"; readonly value: TraceInput }
  | { readonly kind: "span"; readonly value: SpanInput }
  | { readonly kind: "score"; readonly value: ScoreInput }
  | { readonly kind: "feedback"; readonly value: FeedbackRequest }
  | { readonly kind: "outcome"; readonly value: OutcomeRequest }
  | { readonly kind: "run"; readonly value: CompleteRun };
/** Synchronous, content-only masking. Receives owned JSON; return the value to send. */
export type Redact = (item: RedactItem) => RedactItem["value"];
export type RedactStringContext = { readonly kind: RedactItem["kind"]; readonly path: readonly (string | number)[]; readonly key: boolean };
export type RedactionReason = "threw" | "async" | "not_json" | "invalid" | "changed" | "key_collision";

/** Contains only fixed diagnostics and contract field names, never values or the hook's error. */
export class RedactionError extends Error {
  constructor(readonly kind: RedactItem["kind"], readonly reason: RedactionReason, readonly field?: string, readonly id?: string) {
    super(`LittleDB withheld ${kind}${id === undefined ? "" : ` ${JSON.stringify(id)}`}: redaction ${reason}${field === undefined ? "" : ` (${field})`}.`);
    this.name = "RedactionError";
  }
}

// The complete classification lives here. Containers preserve presence; arrays also preserve
// count/order. Only content leaves may change. Tests audit every nested schema/union path.
type Rule = "content" | "structure" | { readonly [key: string]: Rule } | readonly [Rule];
export const REDACTION_FIELDS = {
  trace: {
    id: "structure", name: "structure", kind: "structure", status: "structure", harness: "structure", workflow: "structure",
    workflowOrigin: "structure", versionId: "structure", sessionId: "structure", userId: "structure", environment: "structure",
    experimentId: "structure", datasetItemId: "structure", startTime: "structure", endTime: "structure",
    input: "content", output: "content", metadata: "content", tags: "structure",
    trigger: { kind: "structure", source: "structure", from: "content", label: "content", sessionId: "structure", turnId: "structure", toolCallId: "structure", runId: "structure" },
    compute: { tier: "structure", provider: "structure", instanceType: "structure", vcpu: "structure", memoryGiB: "structure", activeMs: "structure", awakeMs: "structure", vcpuSeconds: "structure", costUsd: "structure" },
    parentTraceId: "structure", parentSpanId: "structure",
  },
  span: {
    traceId: "structure", id: "structure", parentId: "structure", name: "structure", type: "structure", status: "structure",
    startTime: "structure", endTime: "structure", model: "structure", provider: "structure", input: "content", output: "content", attributes: "content",
    error: { message: "content", type: "structure" },
    usage: { inputTokens: "structure", outputTokens: "structure", cacheReadTokens: "structure", cacheWriteTokens: "structure", reasoningTokens: "structure" }, costUsd: "structure",
  },
  score: { id: "structure", traceId: "structure", spanId: "structure", name: "structure", value: "structure", label: "structure", comment: "content", source: "structure", metadata: "content" },
  feedback: {
    traceId: "structure", sessionId: "structure", spanId: "structure", userId: "structure", id: "structure", revision: "structure", name: "structure", thumbs: "structure",
    rating: { value: "structure", scale: "structure" }, comment: "content", survey: "structure",
    answers: [{ question: "structure", value: "structure", scale: "structure", choice: "structure", text: "content" }],
    selection: { quote: "content", prefix: "content", suffix: "content", start: "structure", end: "structure", path: "structure", ref: "structure" },
    tags: "structure", expected: "content", role: "structure", action: "structure", metadata: "content",
  },
  outcome: {
    sessionId: "structure", traceId: "structure", id: "structure", revision: "structure", name: "structure",
    value: "structure", label: "content", amount: "structure", currency: "structure",
    occurredAt: "structure", final: "structure", metadata: "content",
  },
  run: { workerId: "structure", attempt: "structure", traceId: "structure", output: "content", error: "content", scores: [{ name: "structure", value: "structure", label: "structure", comment: "content" }], toolStubs: { stubbedToolCalls: "structure", unmarkedTools: "structure" } },
} as const satisfies Record<RedactItem["kind"], Rule>;

const schemas = { trace: TraceSchema, span: SpanSchema, score: ScoreSchema, feedback: FeedbackRequestSchema, outcome: OutcomeRequestSchema, run: CompleteRunSchema };
type Value<K extends RedactItem["kind"]> = Extract<RedactItem, { kind: K }>["value"];
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const own = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key);

/** Enabled-only boundary. No caller/hook reference or executable serializer survives admission. */
export function admitRedacted<K extends RedactItem["kind"]>(kind: K, value: unknown, redact: Redact): Value<K> {
  let id: string | undefined;
  const fail = (reason: RedactionReason, field?: string): never => { throw new RedactionError(kind, reason, field, id); };
  let parsedInput;
  try { parsedInput = schemas[kind].safeParse(value); }
  catch { return fail("not_json"); }
  if (!parsedInput.success) return fail("invalid");
  const inputId = (parsedInput.data as { id?: unknown }).id;
  if (typeof inputId === "string") id = inputId;
  let baseline: Json;
  try {
    // Materialize exactly once, including supported Date/toJSON values, before the hook.
    baseline = JSON.parse(JSON.stringify(parsedInput.data)) as Json;
  } catch { return fail("not_json"); }
  let result: unknown;
  try { result = redact({ kind, value: copyJson(baseline) } as RedactItem); }
  catch (error) {
    // Preserve only our own helper's fixed diagnostic, never an exception supplied by a hook.
    const reason = error !== null && (typeof error === "object" || typeof error === "function") ? helperFailures.get(error) : undefined;
    if (reason !== undefined) return fail(reason);
    return fail("threw");
  }
  let asynchronous: boolean;
  try { asynchronous = isAsync(result); } catch { return fail("not_json"); }
  if (asynchronous) return fail("async");
  let output: Json;
  try { output = copyJson(result); } catch { return fail("not_json"); }
  // Check the unprojected owned copy, so a new unknown field cannot slip past stripping.
  guard(baseline, output, REDACTION_FIELDS[kind], [], fail);
  try {
    const parsed = schemas[kind].safeParse(output);
    if (!parsed.success) return fail("invalid");
    // Send known schema fields only, independently owned and still strictly JSON.
    return copyJson(parsed.data) as Value<K>;
  } catch (error) {
    if (error instanceof RedactionError) throw error;
    return fail("invalid");
  }
}

/** Strict output copy. No getters, serializers, exotic prototypes, symbols or cycles execute. */
function copyJson(value: unknown, active = new Set<object>()): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || active.has(value)) throw new Error();
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error();
  active.add(value);
  try {
    const entries: [string, Json][] = [];
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      if (typeof key !== "string") throw new Error();
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in descriptor) || !descriptor.enumerable) throw new Error();
      if (array && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= (value as unknown[]).length)) throw new Error();
      if (descriptor.value === undefined && !array) continue;
      entries.push([key, copyJson(descriptor.value, active)]);
    }
    if (!array) return Object.fromEntries(entries);
    if (entries.length !== (value as unknown[]).length) throw new Error();
    return entries.map(([, entry]) => entry);
  } finally { active.delete(value); }
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => own(b, key) && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function guard(before: unknown, after: unknown, rule: Rule, path: string[], fail: (reason: RedactionReason, field?: string) => never): void {
  if (rule === "content") return;
  const changed = () => fail("changed", path.join("."));
  if (rule === "structure") { if (!equal(before, after)) changed(); return; }
  if (Array.isArray(rule)) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return changed();
    before.forEach((entry, index) => guard(entry, after[index], rule[0]!, [...path, "[]"], fail));
    return;
  }
  if (before === null || after === null || typeof before !== "object" || typeof after !== "object" || Array.isArray(before) || Array.isArray(after)) return changed();
  for (const key of Object.keys(after)) if (!own(rule, key)) fail("invalid");
  for (const [key, child] of Object.entries(rule)) {
    const a = before as Record<string, unknown>, b = after as Record<string, unknown>;
    if (child === "content") continue;
    if (own(a, key) !== own(b, key)) fail("changed", [...path, key].join("."));
    if (own(a, key)) guard(a[key], b[key], child, [...path, key], fail);
  }
}

const helperFailures = new WeakMap<object, "key_collision" | "invalid" | "async">();
class HelperFailure {
  constructor(reason: "key_collision" | "invalid" | "async") { helperFailures.set(this, reason); }
}

/** Visit every string value AND key inside content; structure and numbers are unchanged. */
export function redactStrings(fn: (text: string, context: RedactStringContext) => string): Redact {
  return item => {
    // Also guard standalone helper use, before recursively visiting user data.
    const value = copyJson(item.value);
    const transform = (text: string, path: (string | number)[], key: boolean): string => {
      const result = fn(text, { kind: item.kind, path, key });
      if (isAsync(result)) throw new HelperFailure("async");
      if (typeof result !== "string") throw new HelperFailure("invalid");
      return result;
    };
    const content = (data: Json, path: (string | number)[]): Json => {
      if (typeof data === "string") return transform(data, path, false);
      if (Array.isArray(data)) return data.map((entry, index) => content(entry, [...path, index]));
      if (data !== null && typeof data === "object") {
        const entries: [string, Json][] = [], keys = new Set<string>();
        for (const [key, entry] of Object.entries(data)) {
          const masked = transform(key, [...path, key], true);
          if (keys.has(masked)) throw new HelperFailure("key_collision");
          keys.add(masked);
          entries.push([masked, content(entry, [...path, key])]);
        }
        return Object.fromEntries(entries);
      }
      return data;
    };
    const visit = (data: Json, rule: Rule, path: (string | number)[]): Json => {
      if (rule === "content") return content(data, path);
      if (rule === "structure") return data;
      if (Array.isArray(rule)) return (data as Json[]).map((entry, index) => visit(entry, rule[0]!, [...path, index]));
      return Object.fromEntries(Object.entries(data as Record<string, Json>).map(([key, entry]) => [key, own(rule, key) ? visit(entry, (rule as Record<string, Rule>)[key]!, [...path, key]) : entry]));
    };
    return visit(value, REDACTION_FIELDS[item.kind], []) as RedactItem["value"];
  };
}

// Native brand check attaches a rejection handler without adopting arbitrary thenables.
function isAsync(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try { Promise.prototype.then.call(value, () => undefined, () => undefined); return true; } catch { /* not a native promise */ }
  return typeof (value as { then?: unknown }).then === "function";
}
