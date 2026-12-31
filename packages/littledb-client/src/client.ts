import { createAISDK, type AISDKAgent, type AISDKOptions } from "./ai-sdk.js";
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
  createUserActionLog,
  type FeedbackHandlerOptions,
  type FeedbackInput,
  type FeedbackResult,
  type FeedbackRetracted,
  type RetractFeedbackOptions,
  type UserActionOptions,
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
import { LittleDBError, createTransport, isLittleDBAnswer, type RequestOptions } from "./http.js";
import {
  createManagedHarness,
  createManagedWorkflow,
  type ManagedHarness,
  type ManagedHarnessOptions,
  type ManagedWorkflow,
  type ManagedWorkflowOptions,
  type DefaultOverrides,
} from "./managed.js";
import { createAdditions, type Additions } from "./additions.js";
import { createManagedMemory, createMemoryLinks, type ManagedMemory } from "./memory.js";
import { isMemoryEnvironmentName, MEMORY_ENVIRONMENT_PATTERN } from "./memory-environment.js";
import { createResolver, type CodeChange, type Content, type Resolution, type ResolveInput } from "./resolve.js";
import { AgentWorkflowListSchema, OutcomeBatchSchema, ShapeUploadReceiptSchema } from "./contract.js";
import { readSpend, type Spend, type SpendQuery } from "./spend.js";
import { atMost, isRecord, sha256Hex } from "./util.js";
import { createEvalWorker, type EvalWorker, type EvalWorkerOptions } from "./worker.js";
import {
  createAgentWorkflowEvalWorker,
  createWorkflowEvalWorker,
  type AgentWorkflowEvalWorkerOptions,
  type WorkflowEvalWorkerOptions,
} from "./workflow/eval-worker.js";
import { createTracingWorld, type TracingWorldOptions, type WorldLike } from "./workflow/tracing-world.js";

export type LittleDBOptions = {
  /** Set to false to omit input and output from stored-chat and AI SDK traces. */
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
  /** Per-request timeout. Default 10 s (2 s for resolve, 5 s for agent-workflow lookups). */
  readonly timeoutMs?: number | undefined;
  /** The most a resolve waits in all before it falls back. Default 2 s, independent of timeoutMs. */
  readonly resolveTimeoutMs?: number | undefined;
  /** Resolve answers are reused this long (an hour for a sticky key). Default 30 s. */
  readonly resolveCacheTtlMs?: number | undefined;
  /**
   * How often a session's kept answer is checked again, so a rollback reaches sessions already
   * running. A session keeps its version through promotions. Default 30 s.
   */
  readonly revalidateMs?: number | undefined;
  /**
   * A folder this app may write to, for when LittleDB is away. It keeps the last live versions, so a
   * process that starts then runs those instead of your bootstrap. It also keeps the runs and
   * feedback LittleDB did not take, with what people wrote, until LittleDB takes them. Without it
   * the client writes nothing to disk. Leave it out where the disk does not last.
   */
  readonly dir?: string | undefined;
  /**
   * `flush()` and `shutdown()` stop waiting once LittleDB has accepted no batch for this long.
   * Default 5 s. The clock starts again only when LittleDB accepts a batch, so this is not a limit
   * on the whole wait: a long queue on a slow server takes as long as it takes.
   */
  readonly flushTimeoutMs?: number | undefined;
  /**
   * After this many failed resolves in a row, answer from the fallback without asking LittleDB
   * for `breakerCooldownMs` (default 3 failures, 30 s), so an outage adds no wait to new sessions.
   */
  readonly breakerFailures?: number | undefined;
  readonly breakerCooldownMs?: number | undefined;
  /** Hear when LittleDB opened a proposal for a change in your code. Default: one `console.warn` per proposal. */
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
  /** Manage rules and skills from your server, with a project key and a verified app identity. */
  readonly additions: Additions;
  /** Resolve a version and trace replies from your own AI SDK calls. */
  aiSDK<C extends Content>(options: AISDKOptions<C>): AISDKAgent<C>;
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
   * With a `dir` and a `traceId`, feedback that LittleDB is not there to take waits on disk and the
   * result says `waiting: true`: it is not recorded yet.
   */
  feedback(input: FeedbackInput): Promise<FeedbackResult>;
  /**
   * Withdraw every score sent with this feedback id (a user removing a reaction). With a
   * `revision`, LittleDB keeps it, so an older change to the id arriving later changes nothing.
   */
  retractFeedback(id: string, options?: RetractFeedbackOptions): Promise<FeedbackRetracted>;
  /**
   * Tell LittleDB what someone did in your app after a reply, such as "Undid a saved memory" or
   * "Cancelled the order". LittleDB's reviewer sees it as a fact, apart from what users say, and it
   * never counts as a complaint. It throws `TypeError` when you don't say what it is about. If
   * LittleDB can't take it, `onError` hears about it and your app carries on.
   */
  logUserAction(action: string, options: UserActionOptions): Promise<void>;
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
  /**
   * What your hosted agents cost, split by any combination of the groups that your backend signs, and by user,
   * agent, model or purpose: `db.spend({ by: ["org", "user"], from: "2026-12-01", to: "2026-12-31" })`.
   * Reads every row. Needs a key with `read`; throws `LittleDBError` also when the client is offline.
   */
  spend(query?: SpendQuery): Promise<Spend>;
  /** Call any other `/v1` endpoint (datasets, experiments, proposals). Throws `LittleDBError`. */
  request<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>;
  /**
   * Send what is queued, as long as LittleDB keeps accepting it (`flushTimeoutMs`). Never throws,
   * so it is no proof that a run arrived: `stats()` counts what is still queued, saved or dropped.
   */
  flush(): Promise<void>;
  /**
   * Flush and stop sending. Call before the process exits. What LittleDB did not take waits in
   * `dir` for the next process, or is dropped with a warning when there is no `dir`.
   */
  shutdown(): Promise<void>;
  /** Queue counters: queued, sent, dropped, and with a `dir` saved. */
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
  if ((options as { lastKnownFile?: unknown }).lastKnownFile !== undefined) {
    throw new TypeError("lastKnownFile was replaced by dir, a folder that keeps the last live versions and also keeps unsent chats on disk.");
  }
  if (options.dir === "") throw new TypeError("dir needs the path of a folder.");
  const onError = options.onError ?? rateLimitedWarn(options.apiKey);
  const transport = createTransport({
    url: options.url,
    apiKey: options.apiKey,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const flushTimeoutMs = options.flushTimeoutMs ?? 5_000;
  // Loaded only for a `dir`: the client also runs where there is no file system.
  const { dir } = options;
  const files = dir === undefined || offline ? undefined : import("./outbox.js")
    .then(({ openDir }) => openDir(dir, { url: transport.baseUrl, apiKey: options.apiKey }, onError))
    .catch((error: unknown) => { onError(error, { operation: "dir" }); return undefined; });
  const outbox = files?.then((opened) => opened?.outbox);
  const exporter = createExporter({
    transport,
    onError,
    outbox,
    redact: options.redact,
    ...(options.flushIntervalMs === undefined ? {} : { flushIntervalMs: options.flushIntervalMs }),
    ...(options.maxBatch === undefined ? {} : { maxBatch: options.maxBatch }),
    ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
  });
  // Plans and shapes are sent again on the next run, so on the way out they never outlast the traces.
  const leaving = new AbortController();
  const plans = createPlanUploads(transport, onError, leaving.signal);
  // A project key defines this scope. Retain its fingerprint in the process-wide queue.
  const shapeUploads = offline ? undefined : createShapeUploads(
    JSON.stringify([transport.baseUrl, sha256Hex(options.apiKey)]),
    async (hash, schema) => {
      const receipt = ShapeUploadReceiptSchema.parse(await transport.request("PUT", `/output-shapes/${encodeURIComponent(hash)}`, schema, { signal: leaving.signal }));
      if (receipt.hash !== hash) throw new LittleDBError("LittleDB acknowledged a different output shape hash.", 200, "unexpected_response");
    },
    onError,
  );
  const shapeDeps = shapeUploads === undefined ? {} : { shapeUploads };
  const feedbackApi = createFeedbackApi({
    transport, exporter, redact: options.redact, outbox, timeoutMs: Math.min(options.timeoutMs ?? 5_000, 5_000),
  });
  const resolver = createResolver({
    transport,
    ...shapeDeps,
    onError,
    ...(options.resolveTimeoutMs === undefined ? {} : { timeoutMs: options.resolveTimeoutMs }),
    ...(options.resolveCacheTtlMs === undefined ? {} : { cacheTtlMs: options.resolveCacheTtlMs }),
    ...(options.revalidateMs === undefined ? {} : { revalidateMs: options.revalidateMs }),
    lastLive: files?.then((opened) => opened?.lastLive),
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

  const chats = createChatsApi(transport);

  return {
    captureContent: options.captureContent,
    chats: outbox === undefined ? chats : {
      ...chats,
      async deleteUser(user) {
        // LittleDB erases what it has and takes a late run as new. So what waits goes first, and is erased with the rest.
        if (!(await exporter.flush())) {
          throw new LittleDBError("Nothing was erased: runs that LittleDB has not taken still wait in `dir`, and would arrive after the erasure. Try again when LittleDB takes them.", 0, "unsent");
        }
        return chats.deleteUser(user);
      },
    },
    workflows: createHostedWorkflows(transport),
    async check(checkOptions = {}) {
      for (const [path, scope] of [["/ingest", "ingest"], ["/resolve/batch", "resolve"]] as const) {
        try {
          await transport.request("POST", path, scope === "resolve" ? { items: [] } : {}, checkOptions, (status, body) => {
            // LittleDB's own refusal passes, with its details.
            if (isLittleDBAnswer(status, body) && (status >= 300 || scope === "ingest" || (isRecord(body) && Array.isArray(body.items)))) return;
            let origin = "LittleDB", host = "the LittleDB host";
            try { const target = new URL(transport.baseUrl); origin = target.origin; host = target.host; } catch { /* Never echo an invalid URL. */ }
            throw new LittleDBError(safeMessage(`LittleDB check: ${origin} answered HTTP ${status}, but not as LittleDB does. Something on the network may be answering for it: check the URL, and ask for ${host} to be allowed through the proxy or filter.`, [options.apiKey]), status, "unexpected_response");
          });
        } catch (error) {
          if (error instanceof LittleDBError && error.code === "forbidden") {
            const consequence = scope === "resolve"
              ? "Without resolve, the app runs its own prompt."
              : "Without ingest, traces, spans and scores cannot be sent.";
            throw new LittleDBError(`LittleDB check needs the "${scope}" permission. ${consequence} Make a key with "For an app".`, error.status, error.code, error.details);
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
    additions: createAdditions(transport, options.apiKey),
    aiSDK: (agent) => createAISDK(agent, {
      resolve: managedDeps.resolve, exporter, evalWorker, onError, captureContent: options.captureContent !== false,
    }),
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
    logUserAction: createUserActionLog({ ...feedbackApi, onError }),
    feedbackHandler: (handlerOptions) => createFeedbackHandler(handlerOptions, { ...feedbackApi, onError }),
    ...createOutcomeApi(transport, options.redact),
    outcomeSink: (sinkOptions = {}) => createOutcomeSink(sinkOptions, { ...feedbackApi, onError }),
    spend: (query) => {
      if (offline) return Promise.reject(new LittleDBError("Spend is kept in LittleDB. Set LITTLEDB_URL and LITTLEDB_API_KEY.", 0, "no_key"));
      return readSpend((path) => transport.request("GET", path), query);
    },
    request: (method, path, body) => transport.request(method, path.startsWith("/") ? path : `/${path}`, body),
    flush: async () => {
      await Promise.all([exporter.flush(flushTimeoutMs), atMost(Promise.all([plans.flush(), shapeUploads?.flush()]), flushTimeoutMs), resolver.flushSave()]);
    },
    shutdown: async () => {
      await Promise.all([exporter.shutdown(flushTimeoutMs), atMost(Promise.all([plans.shutdown(), shapeUploads?.shutdown()]), flushTimeoutMs), resolver.flushSave()]);
      leaving.abort();
    },
    stats: () => exporter.stats(),
  };
}

let warnedAboutNoKey = false;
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

const NO_KEY = "LITTLEDB_URL is set but LITTLEDB_API_KEY is not, so nothing is sent to LittleDB and your own configuration runs. Get a project API key from your project settings in LittleDB, or use the tracing key printed by `littledb deploy`.";

/**
 * The client for `LITTLEDB_URL` and `LITTLEDB_API_KEY`. Without both it is offline:
 * every resolve answers your bootstrap, traces, scores, feedback and outcomes are dropped, and managed
 * memory mounts no layers. A URL without a key also warns, and `check()` rejects.
 * `LITTLEDB_MEMORY_ENV` sets the default for `db.memory.layers()`.
 */
export function littleDBFromEnv(
  options: Omit<LittleDBOptions, "url" | "apiKey"> = {},
  env: Readonly<Record<string, string | undefined>> = (globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }).process?.env ?? {},
): LittleDB & { readonly offline: boolean } {
  const memoryEnvironment = env.LITTLEDB_MEMORY_ENV;
  if (memoryEnvironment !== undefined && !isMemoryEnvironmentName(memoryEnvironment)) {
    throw new TypeError(`LITTLEDB_MEMORY_ENV must match ${MEMORY_ENVIRONMENT_PATTERN}.`);
  }
  const { LITTLEDB_URL: url, LITTLEDB_API_KEY: apiKey } = env;
  if (url && apiKey) return { ...createLittleDBClient({ ...options, url, apiKey }, false, memoryEnvironment), offline: false };

  const local = { url: "http://littledb.offline", apiKey: "offline" };
  const db = createLittleDBClient({ ...options, redact: undefined, ...local, fetch: offlineFetch }, true, memoryEnvironment);
  const missing = url ? "LITTLEDB_API_KEY" : "LITTLEDB_URL";
  // Once: some apps make a client for each request.
  if (url && !warnedAboutNoKey) {
    warnedAboutNoKey = true;
    console.warn(`[littledb] ${NO_KEY}`);
  }
  const chats = createChatsApi(createTransport({ ...local, fetch: createMemoryChatFetch() }), () => {
    if (env.NODE_ENV === "production") throw new Error(`Stored chats require ${missing} in production.`);
    if (!warnedAboutLocalChats) {
      warnedAboutLocalChats = true;
      console.warn(`[littledb] ${missing} is missing. Stored chats are kept in this process only.`);
    }
  });
  return {
    ...db,
    chats,
    check: async () => {
      if (url) throw new LittleDBError(NO_KEY, 0, "no_key");
      return { ok: true, url: "http://littledb.offline/v1", offline: true };
    },
    offline: true,
  };
}
