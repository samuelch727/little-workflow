import { z } from "zod";

type Contract = typeof import("../contract.js");

// These routes carry JSON even when the SDK does not parse or expose the body.
// Describe the forms exchanged by the client and the current service.
const count = z.number().int().nonnegative();
const ingestResult = z.object({ traces: count, spans: count, scores: count });
const workerClaim = z.object({
  workerId: z.string().min(1).max(200),
  subjects: z.array(z.string()).max(100),
  limit: z.number().int().min(1).max(50),
  leaseMs: z.number().int().min(10_000).max(3_600_000),
});
const workerHeartbeat = z.object({ workerId: z.string().min(1).max(200), attempt: z.number().int().optional() });
const heartbeatResult = z.object({ ok: z.literal(true) });
const completeResult = z.object({ run: z.object({ id: z.string(), status: z.string(), traceId: z.string().nullable() }) });
const errorEnvelope = z.object({ error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }) });

export function wireSchemas(contract: Contract) {
  return {
    "trace": { title: "Trace", schema: contract.TraceSchema },
    "span": { title: "Span", schema: contract.SpanSchema },
    "score": { title: "Score", schema: contract.ScoreSchema },
    "ingest-batch": { title: "Ingest batch", schema: contract.IngestBatchSchema },
    "ingest-result": { title: "Ingest result", schema: ingestResult },
    "resolve-request": { title: "Resolve request", schema: contract.ResolveRequestSchema },
    "resolve-response": { title: "Resolve response", schema: contract.ResolveResponseSchema },
    "feedback-request": { title: "Feedback request", schema: contract.FeedbackRequestSchema },
    "feedback-result": { title: "Feedback result", schema: contract.FeedbackResultSchema },
    "feedback-retracted": { title: "Feedback retracted", schema: contract.FeedbackRetractedSchema },
    "outcome-request": { title: "Outcome request", schema: contract.OutcomeRequestSchema },
    "outcome-batch": { title: "Outcome batch", schema: contract.OutcomeBatchSchema },
    "outcome-receipt": { title: "Outcome receipt", schema: contract.OutcomeReceiptSchema },
    "outcome-response": { title: "Outcome response", schema: contract.OutcomeResponseSchema },
    "outcome-retracted": { title: "Outcome retracted", schema: contract.OutcomeRetractedSchema },
    "claim-request": { title: "Worker claim request", schema: workerClaim },
    "claim-response": { title: "Worker claim response", schema: contract.ClaimResponseSchema },
    "heartbeat-request": { title: "Worker heartbeat request", schema: workerHeartbeat },
    "heartbeat-result": { title: "Worker heartbeat result", schema: heartbeatResult },
    "complete-run": { title: "Complete run request", schema: contract.CompleteRunSchema },
    "complete-result": { title: "Complete run result", schema: completeResult },
    "error": { title: "LittleDB error envelope", schema: errorEnvelope },
  };
}

export const schemaDirectory = new URL("../../wire/v1/schemas/", import.meta.url);

export function generateWireSchemas(contract: Contract): Map<string, string> {
  return new Map(Object.entries(wireSchemas(contract)).map(([name, { title, schema }]) => {
    const filename = `${name}.schema.json`;
    const json = z.toJSONSchema(schema, {
      // Ordinary Zod objects will accept future fields before stripping them.
      io: "input",
      reused: "ref",
      // Context percentages use a custom predicate and are covered by the invalid fixtures.
      unrepresentable: "any",
    });
    return [filename, JSON.stringify({
      ...json,
      $id: `https://little-stack.dev/schemas/littledb/wire/v1/${filename}`,
      title,
    }, null, 2) + "\n"];
  }));
}
