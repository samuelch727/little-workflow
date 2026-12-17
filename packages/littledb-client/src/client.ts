import { errorCauses, safeMessage } from "./network-diagnostics.js";
import { createChatsApi, type LittleDBChats } from "./chats/client.js";
import { createMemoryChatFetch } from "./chats/memory.js";
import { RedactionError, type Redact } from "./redact.js";
import { createHostedWorkflows, type LittleDBWorkflows } from "./workflow/hosted-client.js";
import { createPlanUploads } from "./workflow/plans.js";
import { createShapeUploads } from "./shape-uploads.js";
import type { IngestBatch, ScoreSource } from "./contract.js";
import { createExporter, type ExporterStats, type LittleDBErrorHandler } from "./exporter.js";
import {
  createFeedbackApi,
  createFeedbackHandler,
  type FeedbackHandlerOptions,
  type FeedbackInput,
  type FeedbackResult,
  type FeedbackRetracted,
  type RetractFeedbackOptions,
} from "./feedback.js";
import {
  createOutcomeApi, outcomeId, type OutcomeInput, type OutcomeReceipt, type OutcomeRetracted, type RetractOutcomeOptions,
} from "./outcome.js";
import { createOutcomeSink, type LittleDBOutcomeSink, type OutcomeSinkOptions } from "./harness/outcome-sink.js";
import {
  createHarnessTracer,
  createTurnTraceIds,
  type HarnessTracer,
  type HarnessTracerOptions,
} from "./harness/tracer.js";
import {
  createAgentWorkflowRegistry,
  type AgentWorkflowRegistryOptions,
  type LittleDBAgentWorkflowRegistry,
} from "./harness/registry.js";
import { LittleDBError, createTransport, type RequestOptions } from "./http.js";
import {
  createManagedHarness,
  createManagedWorkflow,
  type ManagedHarness,
  type ManagedHarnessOptions,
  type ManagedWorkflow,
  type ManagedWorkflowOptions,
  type DefaultOverrides,
} from "./managed.js";
import { createManagedMemory, createMemoryLinks, type ManagedMemory } from "./memory.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "./memory-environment.js";
import { createResolver, type CodeChange, type Content, type Resolution, type ResolveInput } from "./resolve.js";
import { AgentWorkflowListSchema, OutcomeBatchSchema, ShapeUploadReceiptSchema } from "./contract.js";
import { sha256Hex } from "./util.js";
import { createEvalWorker, type EvalWorker, type EvalWorkerOptions } from "./worker.js";
import {
  createAgentWorkflowEvalWorker,
  createWorkflowEvalWorker,
  type AgentWorkflowEvalWorkerOptions,
  type WorkflowEvalWorkerOptions,
} from "./workflow/eval-worker.js";
import { createTracingWorld, type TracingWorldOptions, type WorldLike } from "./workflow/tracing-world.js";

export type LittleDBOptions = {
  /** Set to false to omit input and output from stored-chat traces. */
  readonly captureContent?: boolean | undefined;
  /** Synchronous content masking before queueing or sending. Offline never calls it. */
  readonly redact?: Redact | undefined;
  /** The LittleDB server, e.g. `http://localhost:7340` (`/v1` is added when missing). */
  readonly url: string;
  /** A project API key (`ldb_...`). Sent only as a bearer token; never logged. */
  readonly apiKey: string;
  /** Your own `fetch`, for tests or proxies. */
  readonly fetch?: typeof fetch | undefined;
  /** Send queued traces, spans and scores at least this often. Default 1000 ms. */
  readonly flushIntervalMs?: number | undefined;
  /** Items per ingest request. Default 500. */
  readonly maxBatch?: number | undefined;
  /** Items held while LittleDB is unreachable; the oldest are dropped beyond it. Default 10 000. */
  readonly maxQueue?: number | undefined;
  /** Per-request timeout. Default 10 s (5 s for resolve and agent-workflow lookups). */
  readonly timeoutMs?: number | undefined;
  /** Resolve answers are reused this long (an hour for a sticky key). Default 30 s. */
  readonly resolveCacheTtlMs?: number | undefined;
  /**
   * How often a session's kept answer is checked again, so a rollback reaches sessions already
   * running. A session keeps its version through promotions. Default 30 s.
   */
  readonly revalidateMs?: number | undefined;
  /**
   * A JSON file that keeps each subject's last live answer, so a process that starts while
   * LittleDB is down runs the version that was live instead of your bootstrap.
   */
  readonly lastKnownFile?: string | undefined;
  /**
   * After this many failed resolves in a row, answer from the fallback without asking LittleDB
   * for `breakerCooldownMs` (default 3 failures, 30 s), so an outage adds no wait to new sessions.
   */
  readonly breakerFailures?: number | undefined;
  readonly breakerCooldownMs?: number | undefined;
  /** Hear when LittleDB opened a proposal for a change in your code. Default: one `console.info` per proposal. */
  readonly onCodeChange?: ((change: CodeChange) => void) | undefined;
  /**
   * Hear about problems off the app's path (dropped batches, an unreachable server). Default: a
   * `console.warn`, at most once a minute per kind of problem.
   */
  readonly onError?: LittleDBErrorHandler | undefined;
};

export type ScoreOptions = {
  readonly traceId: string;
  /** Score one span instead of the whole trace. */
  readonly spanId?: string | undefined;
  readonly name: string;
  readonly value?: number | undefined;
  readonly label?: string | undefined;
  readonly comment?: string | undefined;
  /** Default `app`. */
  readonly source?: ScoreSource | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  /** Scores are upserted by id. Default: derived from trace, span, name and source, so a retry never duplicates. */
  readonly id?: string | undefined;
};

export type ConnectionCheckOptions = RequestOptions;
export type ConnectionCheckResult = { readonly ok: true; readonly url: string; readonly offline?: true };

export type LittleDB = {
  readonly captureContent?: boolean | undefined;
  /** Server-side stored chats, using a project key with the chats scope. */
  readonly chats: LittleDBChats;
  readonly workflows: LittleDBWorkflows;
  /** Prove ingest/read access without changing project data. Authentication records key usage. */
  check(options?: ConnectionCheckOptions): Promise<ConnectionCheckResult>;
  /**
   * The version to run for a harness or workflow: the live one, or a candidate when this sticky
   * key is in a trial. Cached; falls back to the last answer, then to your bootstrap, so the app
   * never waits on or fails because of LittleDB.
   */
  resolve<C = Content>(input: ResolveInput<C>): Promise<Resolution<C>>;
  /**
   * A harness whose prompt and model LittleDB manages: hand `turnOptions` to `createHarness` and
   * each turn runs its session's version (the live one, a trial candidate, or your bootstrap when
   * LittleDB is unreachable), traced with that version.
   */
  managedHarness<C extends Content, M = never, O extends object = DefaultOverrides<M>, TExtraBody = unknown>(
    options: ManagedHarnessOptions<C, M, O, TExtraBody>,
  ): ManagedHarness<C, O>;
  /** A workflow whose step prompts and models LittleDB manages: `prepare` a run, build from `content`, run in `world`. */
  managedWorkflow<C extends Content, TExtraBody = unknown>(options: ManagedWorkflowOptions<C, TExtraBody>): ManagedWorkflow<C, TExtraBody>;
  /** LittleDB layers attached to agents, with their write and review rules. */
  readonly memory: ManagedMemory;
  /** A harness `onEvent` hook that sends each turn as a trace. */
  harnessTracer(options: HarnessTracerOptions): HarnessTracer;
  /** Wrap a Little Workflow World so each run is also sent as a trace. */
  tracingWorld<W extends WorldLike>(inner: W, options: TracingWorldOptions): W;
  /** A `dynamicWorkflows({ registry })` that puts agent-made workflows behind review in LittleDB. */
  agentWorkflowRegistry(options: AgentWorkflowRegistryOptions): LittleDBAgentWorkflowRegistry;
  /** Run LittleDB experiments for these subjects inside this process. */
  evalWorker(options: EvalWorkerOptions): EvalWorker;
  /**
   * Run one workflow's experiments: build it from each run's version content, run it on the
   * item's input in a World traced into the run's trace, and grade the output.
   */
  workflowEvalWorker<W extends WorldLike>(options: WorkflowEvalWorkerOptions<W>): EvalWorker;
  /**
   * Run the experiments of the workflows an agent made in one harness: each run hands you the
   * proposed definition to build with Little Workflow's `agentWorkflow`, its input and a traced World.
   */
  agentWorkflowEvalWorker<W extends WorldLike>(options: AgentWorkflowEvalWorkerOptions<W>): EvalWorker;
  /** Record a score on a trace (or one of its spans). Queued like traces; returns the score's id. */
  score(options: ScoreOptions): string;
  /** Queue raw traces, spans and scores. */
  ingest(batch: IngestBatch): void;
  /**
   * Send what an end user said about a turn (a thumbs, a rating, a comment, survey answers) from
   * your backend. Sent now, not queued; throws `LittleDBError`, or `TypeError` for invalid input.
   */
  feedback(input: FeedbackInput): Promise<FeedbackResult>;
  /**
   * Withdraw every score sent with this feedback id (a user removing a reaction). With a
   * `revision`, LittleDB keeps it, so an older change to the id arriving later changes nothing.
   */
  retractFeedback(id: string, options?: RetractFeedbackOptions): Promise<FeedbackRetracted>;
  /**
   * A Fetch handler to mount on your own backend, so the browser can send feedback without the
   * API key: `authorize` names the user, the handler forwards with the key.
   */
  feedbackHandler(options: FeedbackHandlerOptions): (request: Request) => Promise<Response>;
  /** Send one backend-reported result for a whole session and await its receipt. */
  outcome(input: OutcomeInput): Promise<OutcomeReceipt>;
  /** Send one atomic batch of session outcomes and receive receipts in input order. */
  outcomes(inputs: readonly OutcomeInput[]): Promise<OutcomeReceipt[]>;
  /** Explicitly withdraw a previously reported outcome by its receipt id. */
  retractOutcome(id: string, options?: RetractOutcomeOptions): Promise<OutcomeRetracted>;
  /** A harness outcome sink: chat reactions and reported outcomes become user feedback. */
  outcomeSink(options?: OutcomeSinkOptions): LittleDBOutcomeSink;
  /** Call any other `/v1` endpoint (datasets, experiments, proposals). Throws `LittleDBError`. */
  request<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>;
  /** Send everything queued now. Never throws. */
  flush(): Promise<void>;
  /** Flush and stop sending. Call before the process exits. */
  shutdown(): Promise<void>;
  /** Queue counters: queued, sent, dropped. */
  stats(): ExporterStats;
};

/** One warning per operation/problem, HTTP status/code or redaction reason per minute, without ids in the key. */
function rateLimitedWarn(apiKey: string): LittleDBErrorHandler {
  const last = new Map<string, number>();
  return (error, { operation, dropped, attempts }) => {
    const now = Date.now();
    const message = safeMessage(error instanceof Error ? error.message : String(error), [apiKey]).replace(/\s+/g, " ").trim();
    const problem = error instanceof LittleDBError
      ? error.status === 0
        ? `${error.problem ?? error.code}\0${errorCauses(error.cause).map((cause) => cause.code).filter(Boolean).join("\0")}`
        : `http\0${error.status}\0${error.code}`
      : error instanceof RedactionError
        ? `redaction\0${error.reason}`
        : "unknown";
    const key = `${operation}\0${problem}`;
    const previous = last.get(key);
    if (previous !== undefined && previous > now - 60_000) return;
    if (last.size >= 128) last.delete(last.keys().next().value!);
    last.set(key, now);
    const loss = dropped === undefined ? "" : `dropped ${dropped} item${dropped === 1 ? "" : "s"}${attempts === undefined ? "" : ` after ${attempts} attempt${attempts === 1 ? "" : "s"}`}: `;
    console.warn(`[littledb] ${operation}: ${loss}${message}`);
  };
}

/** A stable score id, so sending the same score twice updates it instead of adding another. */
export function scoreId(traceId: string, spanId: string | undefined, name: string, source: string): string {
  return `scr_${sha256Hex([traceId, spanId ?? "", name, source].join("\n")).slice(0, 32)}`;
}

/**
 * The LittleDB client: one URL and one API key. Tracing is queued and sent in the background,
 * resolve is cached with fallbacks, so nothing here puts LittleDB on your app's critical path.
 */
export function createLittleDB(options: LittleDBOptions): LittleDB {
  return createLittleDBClient(options, false);
}

function createLittleDBClient(options: LittleDBOptions, offline: boolean, memoryEnvironment?: string): LittleDB {
  if (typeof options.apiKey !== "string" || options.apiKey.length === 0) {
    throw new TypeError("createLittleDB needs an apiKey.");
  }
  const onError = options.onError ?? rateLimitedWarn(options.apiKey);
  const transport = createTransport({
    url: options.url,
    apiKey: options.apiKey,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const exporter = createExporter({
    transport,
    onError,
    redact: options.redact,
    ...(options.flushIntervalMs === undefined ? {} : { flushIntervalMs: options.flushIntervalMs }),
    ...(options.maxBatch === undefined ? {} : { maxBatch: options.maxBatch }),
    ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
  });
  const plans = createPlanUploads(transport, onError);
  // A project key defines this scope. Retain its fingerprint in the process-wide queue.
  const shapeUploads = offline ? undefined : createShapeUploads(
    JSON.stringify([transport.baseUrl, sha256Hex(options.apiKey)]),
    async (hash, schema) => {
      const receipt = ShapeUploadReceiptSchema.parse(await transport.request("PUT", `/output-shapes/${encodeURIComponent(hash)}`, schema));
      if (receipt.hash !== hash) throw new LittleDBError("LittleDB acknowledged a different output shape hash.", 200, "unexpected_response");
    },
    onError,
  );
  const shapeDeps = shapeUploads === undefined ? {} : { shapeUploads };
  const feedbackApi = createFeedbackApi({ transport, exporter, redact: options.redact });
  const resolver = createResolver({
    transport,
    ...shapeDeps,
    onError,
    ...(options.resolveCacheTtlMs === undefined ? {} : { cacheTtlMs: options.resolveCacheTtlMs }),
    ...(options.revalidateMs === undefined ? {} : { revalidateMs: options.revalidateMs }),
    ...(options.lastKnownFile === undefined ? {} : { lastKnownFile: options.lastKnownFile }),
    ...(options.breakerFailures === undefined ? {} : { breakerFailures: options.breakerFailures }),
    ...(options.breakerCooldownMs === undefined ? {} : { breakerCooldownMs: options.breakerCooldownMs }),
    ...(options.onCodeChange === undefined ? {} : { onCodeChange: options.onCodeChange }),
  });
  // Which trace each harness turn went to, so a workflow run a tool call started nests under it.
  const turnTraceIds = createTurnTraceIds();
  // Which memory revisions each turn loaded, and which message and trace saved a memory.
  const memoryLinks = createMemoryLinks();
  const memory = createManagedMemory({ transport, onError, links: memoryLinks, offline, memoryEnvironment });
  const harnessTracer = (tracerOptions: HarnessTracerOptions) => createHarnessTracer(tracerOptions, { exporter, onError, turnTraceIds, memoryLinks, ...shapeDeps });
  const tracingWorld = <W extends WorldLike>(inner: W, worldOptions: TracingWorldOptions) =>
    createTracingWorld(inner, worldOptions, { exporter, onError, turnTraceIds, plans, ...shapeDeps });
  const evalWorker = (workerOptions: EvalWorkerOptions) => createEvalWorker(workerOptions, { transport, exporter, onError, redact: options.redact });
  const agentWorkflowRegistry = (registryOptions: AgentWorkflowRegistryOptions) =>
    createAgentWorkflowRegistry(registryOptions, { transport, onError, tracingWorld });
  const workflowEvalWorker = <W extends WorldLike>(workerOptions: WorkflowEvalWorkerOptions<W>) =>
    createWorkflowEvalWorker(workerOptions, { evalWorker, tracingWorld });
  const managedDeps = {
    resolve: <C>(input: ResolveInput<C>) => resolver.resolve(input),
    harnessTracer,
    tracingWorld,
    agentWorkflowRegistry,
    evalWorker,
    workflowEvalWorker,
    onError,
  };

  return {
    captureContent: options.captureContent,
    chats: createChatsApi(transport),
    workflows: createHostedWorkflows(transport),
    async check(checkOptions = {}) {
      for (const [method, path, scope] of [["POST", "/ingest", "ingest"], ["GET", "/subjects", "read"]] as const) {
        try {
          await transport.request(method, path, method === "POST" ? {} : undefined, checkOptions, (status, body) => {
            const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
            if (status >= 200 && status < 300) {
              if (object(body) && (scope === "ingest" || Array.isArray(body.subjects))) return;
            } else if (object(body) && object(body.error) && typeof body.error.code === "string" && typeof body.error.message === "string") {
              return; // Preserve LittleDB's real error envelope, including its details.
            }
            let origin = "LittleDB", host = "the LittleDB host";
            try { const target = new URL(transport.baseUrl); origin = target.origin; host = target.host; } catch { /* Never echo an invalid URL. */ }
            throw new LittleDBError(safeMessage(`LittleDB check: ${origin} answered HTTP ${status}, but not as LittleDB does. Something on the network may be answering for it: check the URL, and ask for ${host} to be allowed through the proxy or filter.`, [options.apiKey]), status, "unexpected_response");
          });
        } catch (error) {
          if (error instanceof LittleDBError && error.code === "forbidden") {
            const consequence = scope === "read"
              ? "Without read, resolve fails and the app runs its bootstrap."
              : "Without ingest, traces, spans and scores cannot be sent.";
            throw new LittleDBError(`LittleDB check needs the "${scope}" permission. ${consequence} Create a project key with both ingest and read.`, error.status, error.code, error.details);
          }
          throw error;
        }
      }
      return { ok: true, url: safeMessage(transport.baseUrl, [options.apiKey]) };
    },
    resolve: (input) => resolver.resolve(input),
    managedHarness: (managedOptions) => createManagedHarness(managedOptions, managedDeps),
    managedWorkflow: (managedOptions) => createManagedWorkflow(managedOptions, managedDeps),
    memory,
    harnessTracer,
    tracingWorld,
    agentWorkflowRegistry,
    evalWorker,
    workflowEvalWorker,
    agentWorkflowEvalWorker: (workerOptions) =>
      createAgentWorkflowEvalWorker(workerOptions, {
        evalWorker,
        tracingWorld,
        listHandles: async (harness) => {
          const raw = await transport.request("GET", `/agent-workflows?harness=${encodeURIComponent(harness)}`);
          return AgentWorkflowListSchema.parse(raw).workflows.map((workflow) => workflow.handle);
        },
      }),
    score(score) {
      const source = score.source ?? "app";
      const id = score.id ?? scoreId(score.traceId, score.spanId, score.name, source);
      exporter.enqueue({
        scores: [
          {
            id,
            traceId: score.traceId,
            ...(score.spanId === undefined ? {} : { spanId: score.spanId }),
            name: score.name,
            ...(score.value === undefined ? {} : { value: score.value }),
            ...(score.label === undefined ? {} : { label: score.label }),
            ...(score.comment === undefined ? {} : { comment: score.comment }),
            source,
            ...(score.metadata === undefined ? {} : { metadata: options.redact === undefined ? { ...score.metadata } : score.metadata }),
          },
        ],
      });
      return id;
    },
    ingest: (batch) => exporter.enqueue(batch),
    feedback: (input) => feedbackApi.feedback(input),
    retractFeedback: (id, options) => feedbackApi.retractFeedback(id, options),
    feedbackHandler: (handlerOptions) => createFeedbackHandler(handlerOptions, { ...feedbackApi, onError }),
    ...createOutcomeApi(transport, options.redact),
    outcomeSink: (sinkOptions = {}) => createOutcomeSink(sinkOptions, { ...feedbackApi, onError }),
    request: (method, path, body) => transport.request(method, path.startsWith("/") ? path : `/${path}`, body),
    flush: async () => { await Promise.all([plans.flush(), exporter.flush(), shapeUploads?.flush()]); },
    shutdown: async () => { await Promise.all([plans.shutdown(), exporter.shutdown(), shapeUploads?.shutdown()]); },
    stats: () => exporter.stats(),
  };
}

let warnedAboutLocalChats = false;

/** Answers for a client with no LittleDB: your bootstrap runs, nothing is sent anywhere. */
const offlineFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = init?.method ?? "GET";
  const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as Record<string, unknown>;
  const answer = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const path = url.pathname;
  if (method === "POST" && path === "/v1/resolve") {
    return answer(200, {
      subjectId: "offline",
      versionId: null,
      number: null,
      status: null,
      mode: "none",
      content: body.bootstrap ?? null,
      channel: typeof body.channel === "string" ? body.channel : "production",
    });
  }
  if (method === "POST" && path === "/v1/agent-workflows") {
    const revision = typeof body.revision === "number" ? body.revision : 1;
    return answer(200, { subjectId: "offline", versionId: `offline_${String(body.handle)}@${revision}`, number: revision, status: "draft", live: false, proposalId: null });
  }
  if (method === "GET" && path === "/v1/agent-workflows") return answer(200, { workflows: [] });
  if (method === "POST" && path === "/v1/worker/claim") return answer(200, { runs: [] });
  if (method === "POST" && path === "/v1/feedback") return answer(201, { traceId: typeof body.traceId === "string" ? body.traceId : "offline", scores: [] });
  if (method === "POST" && path === "/v1/outcomes") {
    const parsed = OutcomeBatchSchema.safeParse(body);
    if (!parsed.success) return answer(400, { error: { code: "bad_request", message: "Invalid outcome batch" } });
    return answer(201, { outcomes: parsed.data.outcomes.map(item => {
      // Offline receipts for trace targets use the trace id as a local stand-in.
      const sessionKey = item.sessionId ?? item.traceId!;
      return { id: item.id ?? outcomeId(sessionKey, item.name), sessionKey, revision: item.revision ?? null };
    }) });
  }
  if (method === "DELETE" && /^\/v1\/outcomes\/[^/]+$/u.test(path)) return answer(200, { removed: 0 });
  return answer(200, {});
};

/**
 * The client for `LITTLEDB_URL` and `LITTLEDB_API_KEY`. With no `LITTLEDB_URL` it is offline:
 * every resolve answers your bootstrap, traces, scores, feedback and outcomes are dropped, and managed
 * memory mounts no layers. `LITTLEDB_MEMORY_ENV` sets the default for `db.memory.layers()`.
 */
export function littleDBFromEnv(
  options: Omit<LittleDBOptions, "url" | "apiKey"> = {},
  env: Readonly<Record<string, string | undefined>> = (globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }).process?.env ?? {},
): LittleDB & { readonly offline: boolean } {
  const memoryEnvironment = env.LITTLEDB_MEMORY_ENV;
  if (memoryEnvironment !== undefined && !isMemoryEnvironmentName(memoryEnvironment)) {
    throw new TypeError(`LITTLEDB_MEMORY_ENV must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  const url = env.LITTLEDB_URL;
  if (url === undefined || url.length === 0) {
    const url = "http://littledb.offline";
    const apiKey = "offline";
    const db = createLittleDBClient({ ...options, redact: undefined, url, apiKey, fetch: offlineFetch }, true, memoryEnvironment);
    const chats = createChatsApi(createTransport({ url, apiKey, fetch: createMemoryChatFetch() }), () => {
      if (env.NODE_ENV === "production") throw new Error("Stored chats require LITTLEDB_URL in production.");
      if (!warnedAboutLocalChats) {
        warnedAboutLocalChats = true;
        console.warn("[littledb] LITTLEDB_URL is missing. Stored chats are kept in this process only.");
      }
    });
    return { ...db, chats, check: async () => ({ ok: true, url: "http://littledb.offline/v1", offline: true }), offline: true };
  }
  const apiKey = env.LITTLEDB_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new TypeError("LITTLEDB_URL is set but LITTLEDB_API_KEY is not. Get a project API key from your project settings in LittleDB, or use the tracing key printed by `littledb deploy`.");
  }
  return { ...createLittleDBClient({ ...options, url, apiKey }, false, memoryEnvironment), offline: false };
}
