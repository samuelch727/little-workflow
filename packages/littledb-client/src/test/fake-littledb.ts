import { createTestShapeStore } from "../testing-shapes.js";
import { createTestPlanStore } from "../testing-plans.js";
import { createTestFeedbackStore, type TestScore } from "../testing-feedback.js";
// An in-memory stand-in for the LittleDB `/v1` API, served through a `fetch` function. It checks
// request bodies against the contract and keeps what it was sent, so tests can assert on it.
import {
  AgentWorkflowRegistrationSchema,
  CompleteRunSchema,
  IngestBatchSchema,
  ResolveRequestSchema,
  type ClaimedRun,
  type ScoreInput,
  type SpanInput,
  type TraceInput,
} from "../contract.js";

export type FakeRequest = { readonly method: string; readonly path: string; readonly body: unknown; readonly authorization: string | null };

type Handler = (request: FakeRequest) => { status: number; body: unknown } | undefined;

type AgentWorkflowVersion = {
  id: string;
  number: number;
  status: "draft" | "live" | "retired";
  content: Record<string, unknown>;
  externalId: string | null;
};

export function fakeLittleDB(options: { readonly apiKey?: string; readonly scopes?: readonly ("read" | "ingest" | "resolve")[] } = {}) {
  const planStore = createTestPlanStore();
  const shapeStore = createTestShapeStore();
  const apiKey = options.apiKey ?? "ldb_test_key";
  const requests: FakeRequest[] = [];
  const traces = new Map<string, TraceInput>();
  const spans = new Map<string, SpanInput>();
  const scores = new Map<string, ScoreInput>();
  const feedback = new Map<string, TestScore>();
  const feedbackStore = createTestFeedbackStore(traces, spans, feedback);
  const ingestBatches: unknown[] = [];
  const agentWorkflows = new Map<string, { subjectId: string; description?: string; versions: AgentWorkflowVersion[]; trial?: Record<string, unknown> }>();
  const pendingRuns: ClaimedRun[] = [];
  const completions: Array<{ runId: string; body: unknown }> = [];
  const heartbeats: string[] = [];
  const overrides: Handler[] = [];
  let resolution: Record<string, unknown> | undefined;
  let versionCounter = 0;

  const json = (status: number, body: unknown) => ({ status, body });
  const error = (status: number, code: string, message: string) => json(status, { error: { code, message } });

  function route(request: FakeRequest): { status: number; body: unknown } {
    for (const override of overrides) {
      const answer = override(request);
      if (answer !== undefined) return answer;
    }
    const { method, path, body } = request;
    if (request.authorization !== `Bearer ${apiKey}`) return error(401, "unauthorized", "Bad API key.");
    const scope = path === "/v1/ingest" || (method === "PUT" && path.startsWith("/v1/output-shapes/"))
      ? "ingest" : path === "/v1/subjects" ? "read" : path === "/v1/resolve/batch" ? "resolve" : undefined;
    // As on the server, `read` includes `resolve`.
    if (scope !== undefined && options.scopes !== undefined && !options.scopes.includes(scope) && !(scope === "resolve" && options.scopes.includes("read")))
      return error(403, "forbidden", `This needs the "${scope}" permission.`);
    if (method === "GET" && path === "/v1/subjects") return json(200, { subjects: [] });
    const shapeResponse = shapeStore.route(method, path, body);
    if (shapeResponse) return shapeResponse;
    const planResponse = planStore.route(method, path, body);
    if (planResponse) return planResponse;
    if (method === "POST" && path === "/v1/ingest") {
      const parsed = IngestBatchSchema.safeParse(body);
      if (!parsed.success) return error(400, "bad_request", parsed.error.message);
      ingestBatches.push(body);
      const batch = body as { traces?: TraceInput[]; spans?: SpanInput[]; scores?: ScoreInput[] };
      for (const trace of batch.traces ?? []) traces.set(trace.id, { ...traces.get(trace.id), ...trace });
      for (const span of batch.spans ?? []) {
        const key = `${span.traceId}/${span.id}`;
        const previous = spans.get(key);
        // Model the engine's payload fold across requests. Keep the wire rows in ingestBatches.
        spans.set(key, {
          ...(previous?.input === undefined ? {} : { input: previous.input }),
          ...(previous?.output === undefined ? {} : { output: previous.output }),
          ...span,
          ...(previous?.attributes === undefined ? {} : { attributes: { ...previous.attributes, ...span.attributes } }),
        });
      }
      for (const score of batch.scores ?? []) scores.set(score.id ?? `gen_${scores.size}`, score);
      return json(200, { traces: batch.traces?.length ?? 0, spans: batch.spans?.length ?? 0, scores: batch.scores?.length ?? 0 });
    }
    if (method === "POST" && path === "/v1/resolve/batch") return json(200, { items: [] });
    if (method === "POST" && path === "/v1/resolve") {
      const parsed = ResolveRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, "bad_request", parsed.error.message);
      if (resolution !== undefined) return json(200, resolution);
      const input = parsed.data;
      return json(200, {
        subjectId: `sub_${input.slug}`,
        versionId: input.bootstrap === undefined ? null : `ver_${input.slug}_1`,
        number: input.bootstrap === undefined ? null : 1,
        status: input.bootstrap === undefined ? null : "live",
        mode: input.bootstrap === undefined ? "none" : "live",
        content: input.bootstrap ?? null,
        channel: input.channel ?? "production",
        ...(input.outputShapes === undefined ? {} : { unknownShapes: shapeStore.unknown(input.outputShapes) }),
      });
    }
    if (method === "POST" && path === "/v1/agent-workflows") {
      const parsed = AgentWorkflowRegistrationSchema.safeParse(body);
      if (!parsed.success) return error(400, "bad_request", parsed.error.message);
      const input = parsed.data;
      const workflow = agentWorkflows.get(input.handle) ?? { subjectId: `sub_${input.handle}`, versions: [] };
      if (input.description !== undefined) workflow.description = input.description;
      agentWorkflows.set(input.handle, workflow);
      const live = workflow.versions.find((v) => v.status === "live");
      if (live !== undefined && JSON.stringify(live.content) === JSON.stringify(input.definition)) {
        return json(200, { subjectId: workflow.subjectId, versionId: live.id, number: live.number, status: "live", live: true, proposalId: null });
      }
      versionCounter += 1;
      const version: AgentWorkflowVersion = {
        id: `ver_${versionCounter}`,
        number: workflow.versions.length + 1,
        status: "draft",
        content: input.definition,
        externalId: input.revision === undefined ? null : `${input.handle}@${input.revision}`,
      };
      workflow.versions.push(version);
      return json(201, {
        subjectId: workflow.subjectId,
        versionId: version.id,
        number: version.number,
        status: "draft",
        live: false,
        proposalId: `prp_${versionCounter}`,
      });
    }
    if (method === "GET" && path.startsWith("/v1/agent-workflows?")) {
      const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      const includeDrafts = query.get("includeDrafts") === "true";
      return json(200, {
        workflows: [...agentWorkflows.entries()].map(([handle, workflow]) => {
          const live = workflow.versions.find((v) => v.status === "live");
          return {
            handle,
            subjectId: workflow.subjectId,
            description: workflow.description ?? null,
            live: live === undefined ? null : { versionId: live.id, number: live.number, content: live.content, externalId: live.externalId },
            trial: workflow.trial ?? null,
            drafts: includeDrafts
              ? workflow.versions
                  .filter((v) => v.status === "draft")
                  .map((v) => ({ id: v.id, subjectId: workflow.subjectId, number: v.number, status: v.status, content: v.content, externalId: v.externalId }))
              : [],
          };
        }),
      });
    }
    const feedbackResponse = feedbackStore.route(method, path, body);
    if (feedbackResponse) return feedbackResponse;
    if (method === "POST" && path === "/v1/worker/claim") {
      const limit = (body as { limit?: number }).limit ?? 4;
      return json(200, { runs: pendingRuns.splice(0, limit) });
    }
    const complete = /^\/v1\/worker\/runs\/([^/]+)\/complete$/u.exec(path);
    if (method === "POST" && complete !== null) {
      const parsed = CompleteRunSchema.safeParse(body);
      if (!parsed.success) return error(400, "bad_request", parsed.error.message);
      completions.push({ runId: decodeURIComponent(complete[1]!), body });
      return json(200, { run: { id: complete[1], status: parsed.data.error === undefined ? "done" : "pending" } });
    }
    const heartbeat = /^\/v1\/worker\/runs\/([^/]+)\/heartbeat$/u.exec(path);
    if (method === "POST" && heartbeat !== null) {
      heartbeats.push(decodeURIComponent(heartbeat[1]!));
      return json(200, { ok: true });
    }
    return error(404, "not_found", `No route for ${method} ${path}`);
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const request: FakeRequest = {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      body,
      authorization: headers.get("authorization"),
    };
    requests.push(request);
    const answer = route(request);
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    url: "http://littledb.test",
    apiKey,
    fetch: fetchImpl,
    requests,
    plans: planStore.plans,
    shapes: shapeStore.shapes,
    traces,
    spans,
    scores,
    /** User feedback as stored scores, by score id. */
    feedback,
    ingestBatches,
    completions,
    heartbeats,
    pendingRuns,
    /** Answer requests before the default routes; return `undefined` to fall through. */
    override(handler: Handler) {
      overrides.push(handler);
    },
    clearOverrides() {
      overrides.splice(0);
    },
    setResolution(value: Record<string, unknown> | undefined) {
      resolution = value;
    },
    /** Put an agent workflow's draft in a trial: `share` of sessions, all of them on this one arm. */
    agentTrial(handle: string, versionId: string, share: number) {
      const workflow = agentWorkflows.get(handle);
      const version = workflow?.versions.find((v) => v.id === versionId);
      if (workflow === undefined || version === undefined) throw new Error(`No agent workflow version ${handle} ${versionId}`);
      workflow.trial = {
        id: `trl_${handle}`,
        share,
        versionId,
        weight: share,
        arms: [{ versionId, weight: share, number: version.number, content: version.content, externalId: version.externalId }],
      };
    },
    /** Approve an agent workflow's draft: it becomes the live version. */
    promote(handle: string, versionId: string) {
      const workflow = agentWorkflows.get(handle);
      if (workflow === undefined) throw new Error(`No agent workflow ${handle}`);
      for (const version of workflow.versions) {
        if (version.status === "live") version.status = "retired";
        if (version.id === versionId) version.status = "live";
      }
    },
    spansOf(traceId: string): SpanInput[] {
      return [...spans.values()].filter((span) => span.traceId === traceId);
    },
  };
}

export type FakeLittleDB = ReturnType<typeof fakeLittleDB>;
