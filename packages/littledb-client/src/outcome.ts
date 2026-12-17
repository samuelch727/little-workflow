import type { z } from "zod";
import {
  OutcomeBatchSchema,
  OutcomeRequestSchema,
  OutcomeResponseSchema,
  OutcomeRetractedSchema,
  type OutcomeReceipt,
  type OutcomeRequest,
  type OutcomeRetracted,
} from "./contract.js";
import { LittleDBError, type Transport } from "./http.js";
import { admitRedacted, RedactionError, type Redact } from "./redact.js";
import { sha256Hex } from "./util.js";

/** A backend report for a session, or for the session of an already stored trace. */
export type OutcomeInput = Readonly<OutcomeRequest>;
export type { OutcomeReceipt, OutcomeRetracted };

export type RetractOutcomeOptions = {
  /** At least the stored revision when the outcome is revisioned. */
  readonly revision?: number | undefined;
};

/** The engine's default id for this measurement on a session. */
export function outcomeId(sessionKey: string, name: string): string {
  return `out_${sha256Hex(`${sessionKey}\n${name}`).slice(0, 32)}`;
}

type Check<T> = { ok: true; value: T } | { ok: false; error: string };

/** Check a report before sending it. Returns the request item or the first problem. */
export function checkOutcome(input: unknown): Check<OutcomeRequest> {
  return check(OutcomeRequestSchema, input);
}

function check<T>(schema: z.ZodType<T>, input: unknown): Check<T> {
  try {
    const parsed = schema.safeParse(input);
    if (parsed.success) return { ok: true, value: parsed.data };
    const issue = parsed.error.issues[0];
    if (issue === undefined) return { ok: false, error: "Invalid outcome." };
    const path = issue.path.map(String).join(".");
    const error = path === "" ? issue.message : `${path}: ${issue.message}`;
    return { ok: false, error: error.replace(/[\r\n\u2028\u2029]+/gu, " ") };
  } catch {
    return { ok: false, error: "Expected JSON data." };
  }
}

export function createOutcomeApi(transport: Transport, redact?: Redact) {
  async function outcomes(inputs: readonly OutcomeInput[]): Promise<OutcomeReceipt[]> {
    const checked = check(OutcomeBatchSchema, { outcomes: inputs });
    if (!checked.ok) throw new LittleDBError(`Invalid outcome: ${checked.error}`, 400, "bad_request");
    let items = checked.value.outcomes;
    if (redact !== undefined) {
      try {
        items = items.map(item => admitRedacted("outcome", item, redact));
      } catch (error) {
        const details = error instanceof RedactionError ? { reason: error.reason } : undefined;
        throw new LittleDBError("LittleDB withheld the outcome batch during redaction.", 400, "redaction", details);
      }
    }
    const raw = await transport.request("POST", "/outcomes", { outcomes: items });
    const parsed = OutcomeResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.outcomes.length !== items.length) {
      throw new LittleDBError("LittleDB returned an invalid outcome receipt batch.", 502, "invalid_response");
    }
    return parsed.data.outcomes;
  }

  return {
    async outcome(input: OutcomeInput): Promise<OutcomeReceipt> {
      return (await outcomes([input]))[0]!;
    },
    outcomes,
    async retractOutcome(id: string, { revision }: RetractOutcomeOptions = {}): Promise<OutcomeRetracted> {
      if (typeof id !== "string" || id === "" || id === "." || id === "..") {
        throw new LittleDBError("retractOutcome needs the id of a stored outcome that can appear in a URL.", 400, "bad_request");
      }
      let segment: string;
      try {
        segment = encodeURIComponent(id);
      } catch {
        throw new LittleDBError("retractOutcome needs an outcome id that can be encoded as a URL path segment.", 400, "bad_request");
      }
      if (revision !== undefined && !(Number.isSafeInteger(revision) && revision >= 0)) {
        throw new LittleDBError("A retraction's revision is a nonnegative safe integer.", 400, "bad_request");
      }
      const query = revision === undefined ? "" : `?revision=${revision}`;
      const raw = await transport.request("DELETE", `/outcomes/${segment}${query}`);
      const parsed = OutcomeRetractedSchema.safeParse(raw);
      if (!parsed.success) {
        throw new LittleDBError("LittleDB returned an invalid outcome retraction receipt.", 502, "invalid_response");
      }
      return parsed.data;
    },
  };
}
