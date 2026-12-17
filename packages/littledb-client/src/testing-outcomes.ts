import { OutcomeBatchSchema, type OutcomeReceipt, type OutcomeRequest, type TraceInput } from "./contract.js";
import { outcomeId } from "./outcome.js";

export type TestOutcome = Readonly<{
  id: string;
  sessionKey: string;
  revision: number | null;
  name: string;
  value: number | null;
  label: string | null;
  amount: number | null;
  currency: string | null;
  occurredAt: string;
  receivedAt: string;
  final: boolean;
  metadata: NonNullable<OutcomeRequest["metadata"]> | null;
}>;

function outcomeTime(occurredAt: NonNullable<OutcomeRequest["occurredAt"]>): string {
  let milliseconds: number;
  if (typeof occurredAt === "number") {
    milliseconds = Math.trunc(occurredAt);
  } else {
    // Chrono accepts second 60 and truncates fractional seconds to milliseconds.
    const leap = occurredAt.replace(/:60(?=[.Zz+-])/u, ":59");
    milliseconds = Date.parse(leap) + (leap === occurredAt ? 0 : 1000);
  }
  const date = new Date(milliseconds);
  const year = date.getUTCFullYear();
  return year >= -262143 && year <= 262142 ? date.toISOString() : "1970-01-01T00:00:00.000Z";
}

export function createTestOutcomeStore(traces: ReadonlyMap<string, TraceInput>) {
  const outcomes = new Map<string, TestOutcome>();
  const withdrawn = new Map<string, number>();

  function sessionKey(report: OutcomeRequest): string | undefined {
    if (report.sessionId != null) return report.sessionId;
    if (report.traceId == null) return undefined;
    let trace = traces.get(report.traceId);
    const seen = new Set<string>();
    while (trace !== undefined) {
      if (trace.sessionId !== undefined) return trace.sessionId;
      seen.add(trace.id);
      const parent = trace.parentTraceId === undefined ? undefined : traces.get(trace.parentTraceId);
      if (parent === undefined || seen.has(parent.id)) return trace.id;
      trace = parent;
    }
    return undefined;
  }

  function record(body: unknown) {
    const parsed = OutcomeBatchSchema.safeParse(body);
    if (!parsed.success) {
      const details = parsed.error.issues.map(issue => ({ path: issue.path.join("."), message: issue.message }));
      return { status: 400, body: { error: { code: "bad_request", message: "Invalid request", details } } };
    }

    // Resolve all targets before mutating so a missing trace rolls back the entire batch.
    const resolved: { report: OutcomeRequest; sessionKey: string }[] = [];
    for (const report of parsed.data.outcomes) {
      const key = sessionKey(report);
      if (key === undefined) {
        return { status: 404, body: { error: { code: "trace_not_found", message: "Trace not found" } } };
      }
      resolved.push({ report, sessionKey: key });
    }
    const now = Date.now();
    const receivedAt = new Date(now).toISOString();
    const receipts: OutcomeReceipt[] = resolved.map(({ report, sessionKey }) => {
      const id = report.id ?? outcomeId(sessionKey, report.name);
      const stored = outcomes.get(id)?.revision ?? withdrawn.get(id);
      const revision = report.revision ?? null;
      if (stored !== undefined && (revision === null || revision <= stored)) {
        return { id, sessionKey, revision: stored, stale: true };
      }

      withdrawn.delete(id);
      outcomes.set(id, {
        id, sessionKey, revision, name: report.name,
        value: report.value ?? null, label: report.label ?? null,
        amount: report.amount ?? null, currency: report.currency ?? null,
        occurredAt: outcomeTime(report.occurredAt ?? now), receivedAt,
        final: report.final ?? true, metadata: report.metadata ?? null,
      });
      return { id, sessionKey, revision };
    });
    return { status: receipts.every(receipt => receipt.stale === true) ? 200 : 201, body: { outcomes: receipts } };
  }

  function retract(id: string, query: string | null) {
    const revision = query === null ? undefined : Number(query);
    if (query !== null && (!/^[-+]?\d+$(?!\s)/u.test(query) || !Number.isSafeInteger(revision) || Number(query) < 0)) {
      return { status: 400, body: { error: { code: "bad_request", message: "revision must be a nonnegative safe integer" } } };
    }
    const outcome = outcomes.get(id);
    const stored = outcome?.revision ?? withdrawn.get(id);
    if (outcome === undefined && stored === undefined) {
      return { status: 404, body: { error: { code: "not_found", message: "Outcome not found" } } };
    }
    if (stored !== undefined && (revision === undefined || revision < stored)) {
      return { status: 200, body: { removed: 0, stale: true, revision: stored } };
    }

    if (revision !== undefined) withdrawn.set(id, revision);
    return { status: 200, body: { removed: Number(outcomes.delete(id)) } };
  }

  return {
    outcomes,
    route(method: string, url: URL, body: unknown) {
      if (method === "POST" && url.pathname === "/v1/outcomes") return record(body);
      if (method === "DELETE") {
        const match = /^\/v1\/outcomes\/([^/]+)$/u.exec(url.pathname);
        if (match !== null) return retract(decodeURIComponent(match[1]!), url.searchParams.get("revision"));
      }
      return undefined;
    },
  };
}
