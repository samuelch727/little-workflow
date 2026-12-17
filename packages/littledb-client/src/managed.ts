import { declaredShapes, type HarnessShapeSource, type WorkflowShapeSource } from "./output-shape.js";
import type { HarnessEventContext, HarnessExecutionSnapshot, HarnessSession, HarnessSnapshotRegistry, SnapshotContext, ToolGate } from "@little-stack/harness";
import { digest as executionDigest } from "./harness-contract-v1/harness.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { ResolvedModelSchema, type Caller, type DeclaredShapes, type ResolvedModel } from "./contract.js";
import { currentEvalContext, currentEvalRun, evalRunOf, pinFor } from "./eval-context.js";
import type { LittleDBErrorHandler } from "./exporter.js";
import { readTraceUserId, type HarnessEventLike, type HarnessTracer, type HarnessTracerOptions } from "./harness/tracer.js";
import { assertWorkflowMemorySubject, readWorkflowMemory, type LayersMemory, type WorkflowMemory } from "./memory.js";
import { isModelId } from "./models.js";
import { clipText, isRecord } from "./util.js";
import type { AgentWorkflowRegistryOptions, LittleDBAgentWorkflowRegistry } from "./harness/registry.js";
import type { Content, ContentSchema, Resolution, ResolveInput } from "./resolve.js";
import type { EvalWorker, EvalWorkerOptions } from "./worker.js";
import type { WorkflowEvalWorkerOptions } from "./workflow/eval-worker.js";
import type { TracingWorldOptions, WorldLike } from "./workflow/tracing-world.js";

/**
 * The turn a managed harness is asked about. `HarnessTurnContext` from `@little-stack/harness`
 * fits it, so `turnOptions` goes straight into `createHarness`.
 */
export type ManagedTurnLike<TExtraBody = unknown> = {
  readonly sessionId: string;
  readonly harness?: HarnessShapeSource | undefined;
  /** The Harness session handle, when called by the turn hook. */
  readonly session?: Pick<HarnessSession, "id" | "dataDir"> | undefined;
  readonly extraBody?: TExtraBody | undefined;
  readonly toolGate?: ToolGate | undefined;
  readonly trigger?:
    | { readonly kind: string; readonly source?: string | undefined; readonly from?: string | undefined; readonly label?: string | undefined }
    | undefined;
  /** A parked turn continuing: the trusted Harness runtime loads its saved `pin` by continuation ID. */
  readonly resumed?: { readonly pin?: unknown; readonly continuationId?: string } | undefined;
};

/** What `turnOptions` tells the turn's caller (Harness `metadata`): the version the turn ran. */
export type ManagedTurnMetadata = {
  readonly littledb: {
    readonly subject: string;
    readonly versionId: string | null;
    readonly number: number | null;
    readonly mode: Resolution["mode"];
    readonly executionHash?: HarnessExecutionSnapshot["executionHash"];
    readonly registryHash?: HarnessExecutionSnapshot["registryHash"];
    readonly envelopeHash?: HarnessExecutionSnapshot["envelopeHash"];
    readonly pins?: HarnessExecutionSnapshot["pins"];
  };
};

/** The model slots a version's `model` may name, as a map or a lookup. */
export type ModelSlots<M> = Readonly<Record<string, M>> | ((slot: string) => M | undefined);

/** What the default `apply` sets: the system prompt, and the model when `models` names the slot. */
export type DefaultOverrides<M> = {
  system?: string;
  model?: M;
  temperature?: number;
  executionSnapshot?: HarnessExecutionSnapshot;
};

export type ManagedHarnessOptions<C extends Content, M, O extends object, TExtraBody> = {
  /** Opt into format-1 execution using actual installed code, policy and a concrete code model. */
  readonly execution?: {
    readonly registry: HarnessSnapshotRegistry;
    readonly model: SnapshotContext["model"];
    /** Isolated, version-independent state identities. Evaluations supply fresh state per run. */
    readonly state: (turn: ManagedTurnLike<TExtraBody>) =>
      | Pick<SnapshotContext, "toolState" | "memorySnapshot">
      | Promise<Pick<SnapshotContext, "toolState" | "memorySnapshot">>;
  };
  /** The harness's slug in LittleDB. */
  readonly slug: string;
  /** Release channel. Default `production`. */
  readonly channel?: string | undefined;
  /**
   * The agent as your code has it, usually `{ system, model }` with `system` read from
   * `instructions.md`. It becomes version 1; after that, editing it opens a "Changed in code"
   * proposal that LittleDB carries onto the live version. It also runs when LittleDB is unreachable.
   */
  readonly bootstrap: NoInfer<C>;
  /**
   * What a version may hold, as a Zod schema. A version that does not match never runs (your
   * bootstrap does), and LittleDB checks every candidate against it before spending anything.
   */
  readonly schema?: ContentSchema<C> | undefined;
  /** The JSON Schema to send LittleDB instead of the one made from `schema`. */
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  /**
   * The models a version's `model` may name, by slot, e.g. `{ fast: anthropic("claude-haiku-5-5"),
   * smart: anthropic("claude-sonnet-5-5") }`. Without it the default `apply` never changes the model.
   */
  readonly models?: ModelSlots<M> | undefined;
  /**
   * Run the model LittleDB holds for this harness (resolve's `model`: the version's, the agent's
   * setting or the project's default) on every turn, so your code names none. Usually
   * `createModelResolver({ providers: { deepseek: createDeepSeek } })` from
   * `@little-stack/littledb/models`. A slot from `models` still wins, and without this the
   * harness's own model runs.
   */
  readonly resolveModel?: ((model: ResolvedModel) => M) | undefined;
  /**
   * Turn a version's content into the turn's options. Default: `system`, `temperature`, and
   * `model` through `models`. Throw to reject a version: the bootstrap runs instead.
   */
  readonly apply?: ((content: C, turn: ManagedTurnLike<TExtraBody>) => O) | undefined;
  /** The key that keeps someone on one version (and one side of a trial). Default the session id. */
  readonly stickyKey?: ((turn: ManagedTurnLike<TExtraBody>) => string | undefined) | undefined;
  /**
   * The workflow that started this turn, so LittleDB learns who calls the agent. Default: from a
   * `workflow` trigger's `source`.
   */
  readonly caller?: ((turn: ManagedTurnLike<TExtraBody>) => Caller | undefined) | undefined;
  /** Trace every turn into LittleDB (default), with these tracer options, or `false`. */
  readonly trace?: false | (Omit<HarnessTracerOptions, "harness" | "resolution" | "resolutionFor" | "versionId" | "traceId" | "traceIdFor" | "userId" | "userIdFor"> & {
    /** An opaque ID, or a per-turn ID derived from backend-authenticated context. */
    readonly userId?: string | ((turn: ManagedTurnLike<TExtraBody>) => string | null | undefined) | undefined;
  }) | undefined;
  /** Options for `registry`, the review of workflows the agent defines. */
  readonly agentWorkflows?: Omit<AgentWorkflowRegistryOptions, "harness"> | undefined;
};

/** What one session runs: LittleDB's answer, the content, and the options it became. */
export type ManagedSession<C, O> = {
  readonly resolution: Resolution<C>;
  readonly content: C;
  readonly overrides: O;
};

export type ManagedHarness<C, O> = {
  readonly slug: string;
  readonly channel: string;
  /**
   * The Harness `turnOptions` hook: `createHarness({ ..., turnOptions: support.turnOptions })`.
   * Each turn gets its session's version, and its events are traced with that version. It returns
   * the version as `metadata`, and pins it (`pin`) so a parked turn that continues runs and is
   * traced as the version it parked on, without resolving again, even if another one is live now.
   */
  readonly turnOptions: (turn: ManagedTurnLike) => Promise<
    O & { toolGate?: ToolGate; onEvent?: HarnessTracer["onEvent"]; metadata: ManagedTurnMetadata; pin: { readonly littledb: unknown } }
  >;
  /** What a session runs (resolved now if it has not had a turn yet). For reports and tests. */
  session(sessionId: string): Promise<ManagedSession<C, O>>;
  /** The tracer behind `turnOptions`, for the trace of a session's latest turn. `undefined` with `trace: false`. */
  readonly tracer: HarnessTracer | undefined;
  /** A `dynamicWorkflows({ registry })` for this harness, so workflows the agent defines go to review. */
  readonly registry: LittleDBAgentWorkflowRegistry;
  /**
   * Run this harness's experiments here. Inside `run`, a turn of this harness runs the run's
   * version and traces into the run's trace, so `run` only calls `generateHarness`.
   * Safe experiments automatically guard managed Harness turns.
   */
  evalWorker(options: Omit<EvalWorkerOptions, "subjects" | "safeRuns">): EvalWorker;
};

export type ManagedWorkflowOptions<C extends Content, TExtraBody = unknown> = {
  /** The workflow's slug in LittleDB. */
  readonly slug: string;
  /** The declaration for direct prepare() calls, before the workflow runs. */
  readonly workflow?: WorkflowShapeSource | undefined;
  readonly channel?: string | undefined;
  /** The step prompts and models as your code has them, e.g. `{ steps: { decide: { prompt, model } } }`. */
  readonly bootstrap: NoInfer<C>;
  readonly schema?: ContentSchema<C> | undefined;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  /** Trace every run into LittleDB (default), with these options, or `false`. */
  readonly trace?: false | Omit<TracingWorldOptions, "workflow" | "resolution" | "versionId"> | undefined;
  /**
   * Layers the run reads, read-only. Pass a db.memory.layers declaration.
   * `prepare` loads it and hands back `memory.note()` for the steps that should see it; the run's
   * trace records which revisions it read.
   */
  readonly memory?: LayersMemory<TExtraBody> | undefined;
};

/** What names a run's version again if it resumes: `versionedHarnessWorkflow` keeps it with the run. */
export type ManagedWorkflowVersion = Pick<Resolution, "subjectId" | "versionId" | "number" | "status" | "mode">;

/** One run of a managed workflow: the content to build it from, and its World wrapped for tracing. */
export type ManagedWorkflowRun<C> = {
  readonly content: C;
  readonly resolution: Resolution<C>;
  readonly version: ManagedWorkflowVersion;
  /** The memory the workflow named, as this run read it. Empty when it named none. */
  readonly memory: WorkflowMemory;
  /** Your World, traced into LittleDB with this run's version. */
  world<W extends WorldLike>(inner: W): W;
};

export type ManagedWorkflow<C, TExtraBody = unknown> = {
  readonly slug: string;
  readonly channel: string;
  readonly bootstrap: C;
  /** The version to run for this key (a session or user id), and a World to run it in. */
  prepare(options?: {
    readonly stickyKey?: string | undefined;
    /** A local declaration supplied by versionedHarnessWorkflow or a direct caller. */
    readonly workflow?: WorkflowShapeSource | undefined;
    readonly caller?: Caller | undefined;
    /** The authorized context the memory keys callback reads for this run. */
    readonly extraBody?: TExtraBody | undefined;
    /**
     * A run resuming: the content it started with and the `version` `prepare` gave it then. Nothing
     * is resolved; the run is traced as that version, even if another one is live now.
     */
    readonly pinned?: { readonly content: C; readonly version?: unknown } | undefined;
  }): Promise<ManagedWorkflowRun<C>>;
  /** Run this workflow's experiments here: see `db.workflowEvalWorker`. */
  evalWorker<W extends WorldLike>(options: Omit<WorkflowEvalWorkerOptions<W>, "workflow">): EvalWorker;
};

type Deps = {
  readonly resolve: <C>(input: ResolveInput<C>) => Promise<Resolution<C>>;
  readonly harnessTracer: (options: HarnessTracerOptions) => HarnessTracer;
  readonly tracingWorld: <W extends WorldLike>(inner: W, options: TracingWorldOptions) => W;
  readonly agentWorkflowRegistry: (options: AgentWorkflowRegistryOptions) => LittleDBAgentWorkflowRegistry;
  readonly evalWorker: (options: EvalWorkerOptions) => EvalWorker;
  readonly workflowEvalWorker: <W extends WorldLike>(options: WorkflowEvalWorkerOptions<W>) => EvalWorker;
  readonly onError: LittleDBErrorHandler;
};

async function shapesFor(
  declaration: HarnessShapeSource | WorkflowShapeSource | undefined,
  onError: LittleDBErrorHandler,
): Promise<DeclaredShapes | undefined> {
  if (declaration === undefined) return undefined;
  try {
    return await declaredShapes(declaration);
  } catch (error) {
    try { onError(error, { operation: "outputShape" }); } catch { /* Resolve is still usable. */ }
    return undefined;
  }
}

const MAX_SESSIONS = 10_000;
const MAX_RUN_TRACERS = 100;

function lookup<M>(models: ModelSlots<M> | undefined, slot: string): M | undefined {
  if (models === undefined) return undefined;
  return typeof models === "function" ? models(slot) : Object.prototype.hasOwnProperty.call(models, slot) ? models[slot] : undefined;
}

/** The default `apply`: a version's `system`, `temperature` and `model` slot as turn options. */
function defaultApply<M>(models: ModelSlots<M> | undefined, slug: string, warn: (message: string) => void) {
  return (content: Content): DefaultOverrides<M> => {
    const out: DefaultOverrides<M> = {};
    if (typeof content.system === "string") out.system = content.system;
    if (typeof content.temperature === "number") out.temperature = content.temperature;
    // A `provider/model` id is LittleDB's to run (`resolveModel`), not a slot.
    if (typeof content.model === "string" && !isModelId(content.model)) {
      if (models === undefined) {
        warn(`harness:${slug} runs model slot "${content.model}", but managedHarness has no \`models\`, so the harness's own model runs.`);
      } else {
        const model = lookup(models, content.model);
        if (model === undefined) throw new Error(`The version names model slot "${content.model}", which \`models\` does not have.`);
        out.model = model;
      }
    }
    return out;
  };
}

/** A workflow trigger names the workflow that called the agent. */
function triggerCaller(turn: ManagedTurnLike): Caller | undefined {
  const trigger = turn.trigger;
  if (trigger?.kind !== "workflow" || trigger.source === undefined || trigger.source.length === 0) return undefined;
  return { kind: "workflow", slug: trigger.source, ...(trigger.label === undefined ? {} : { step: trigger.label.slice(0, 200) }) };
}

export function createManagedHarness<C extends Content, M, O extends object, TExtraBody>(
  options: ManagedHarnessOptions<C, M, O, TExtraBody>,
  deps: Deps,
): ManagedHarness<C, O> {
  if (typeof options.slug !== "string" || options.slug.length === 0) throw new TypeError("managedHarness needs the harness's slug.");
  const channel = options.channel ?? "production";
  const warned = new Set<string>();
  const warn = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    deps.onError(new Error(message), { operation: "managedHarness" });
  };
  const apply = (options.apply ?? defaultApply(options.models, options.slug, warn)) as (content: C, turn: ManagedTurnLike<TExtraBody>) => O;
  type Session = ManagedSession<C, O> & {
    readonly modelDecision: ResolvedModel | null;
    readonly snapshot?: HarnessExecutionSnapshot;
  };
  const sessions = new Map<string, Session>();
  const runTracers = new Map<string, HarnessTracer>();
  const { userId, ...trace } = options.trace || {};
  const staticTrace = typeof userId === "string" ? { ...trace, userId } : trace;
  const userIdForTurn = typeof userId === "function" ? userId : undefined;
  const turnUser = userIdForTurn === undefined ? undefined : new AsyncLocalStorage<{ sessionId: string; userId: string } | undefined>();
  type TraceSession = NonNullable<ManagedTurnLike["session"]>;
  const continuationUsers = new Map<string, {
    readonly userId: string;
    readonly sessionId: string;
    readonly hostScope: string | TraceSession;
    continuationId?: string;
  }>();
  const tracer =
    options.trace === false
      ? undefined
      : deps.harnessTracer({
          ...staticTrace,
          harness: options.slug,
          resolutionFor: (sessionId) => sessions.get(sessionId)?.resolution,
          ...(turnUser === undefined ? {} : { userIdFor: (sessionId: string) => {
            const scoped = turnUser.getStore();
            return scoped?.sessionId === sessionId ? scoped.userId : undefined;
          } }),
        });
  let registry: LittleDBAgentWorkflowRegistry | undefined;

  function attributionFor(turn: ManagedTurnLike, value: string | null | undefined): string | undefined {
    // An explicit answer applies to this execution. A thrown callback (null) also bypasses fallback.
    if (value !== undefined) return value === null ? undefined : clipText(value, 200);
    if (turn.extraBody !== undefined || turn.resumed === undefined) return undefined;
    const { continuationId, pin } = turn.resumed;
    const session = turn.session;
    if (typeof continuationId !== "string" || !continuationId.trim() || session?.id !== turn.sessionId) return undefined;
    const ours = isRecord(pin) ? pin.littledb : undefined;
    const token = isRecord(ours) ? ours.traceUserToken : undefined;
    const saved = typeof token === "string" ? continuationUsers.get(token) : undefined;
    // Harness retrieves this pin for the exact continuation in the session's durable store.
    // Check the host scope as well. A custom host without a data directory must keep its session handle.
    if (saved === undefined || saved.sessionId !== session.id || saved.hostScope !== (session.dataDir || session)) return undefined;
    if (saved.continuationId !== undefined && saved.continuationId !== continuationId) return undefined;
    saved.continuationId = continuationId;
    return saved.userId;
  }

  function rememberAttribution(turn: ManagedTurnLike, userId: string | undefined): string | undefined {
    if (userId === undefined || turn.session?.id !== turn.sessionId) return undefined;
    // Only an opaque correlation token goes in the durable pin. The identifier stays in memory.
    const token = randomUUID();
    continuationUsers.set(token, {
      userId,
      sessionId: turn.sessionId,
      hostScope: turn.session.dataDir || turn.session,
    });
    if (continuationUsers.size > MAX_SESSIONS) {
      const oldest = continuationUsers.keys().next().value;
      if (oldest !== undefined) continuationUsers.delete(oldest);
    }
    return token;
  }

  /** LittleDB's model for the turn, unless `apply` already chose one (a slot). A missing key fails the turn. */
  const withModel = (overrides: O, resolution: Resolution<C>): Pick<Session, "overrides" | "modelDecision"> => {
    if (options.resolveModel === undefined || resolution.model === undefined || (overrides as { model?: unknown }).model !== undefined) return { overrides, modelDecision: null };
    return { overrides: { ...overrides, model: options.resolveModel(resolution.model) }, modelDecision: resolution.model };
  };

  const keep = (sessionId: string, session: Session) => {
    sessions.delete(sessionId);
    sessions.set(sessionId, session);
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  };

  async function execution(
    session: Session,
    turn: ManagedTurnLike<TExtraBody>,
    pinned?: HarnessExecutionSnapshot,
  ): Promise<Session> {
    if (session.content.harnessFormat !== 1) {
      if (options.execution)
        throw new TypeError("Execution snapshots require admitted harnessFormat:1 content.");
      return session;
    }
    const installed = options.execution;
    if (!installed)
      throw new TypeError("harnessFormat:1 requires an owner-installed execution registry.");
    const evalContext = currentEvalContext();
    if (evalContext) {
      const expected = pinFor("harness", options.slug);
      if (
        !expected ||
        session.resolution.versionId !== expected.versionId ||
        executionDigest(session.content) !== executionDigest(expected.content) ||
        session.resolution.fallback ||
        session.resolution.mode === "none"
      )
        throw new TypeError(
          "An evaluation must execute its exact pinned version; bootstrap and fallback are unavailable.",
        );
    }
    const model =
      (session.overrides as { model?: SnapshotContext["model"] }).model ?? installed.model;
    const state = await installed.state(turn);
    let snapshot: HarnessExecutionSnapshot;
    if (pinned) {
      snapshot = (await installed.registry.verify(pinned, model)).snapshot;
      if (executionDigest(snapshot.content) !== executionDigest(session.content))
        throw new TypeError("The parked content and execution snapshot disagree.");
      if (
        snapshot.pins.toolState !== state.toolState ||
        snapshot.pins.memorySnapshot !== state.memorySnapshot
      )
        throw new TypeError("The parked execution state is unavailable or changed.");
    } else {
      const served = evalContext
        ? installed.registry.validate(session.content)
        : installed.registry.serve(session.content);
      snapshot = await installed.registry.snapshot(
        served.content,
        {
          ...state,
          model,
          modelDecision: session.modelDecision === null ? null : JSON.parse(JSON.stringify(session.modelDecision)),
        },
        "warnings" in served ? (served.warnings as HarnessExecutionSnapshot["warnings"]) : [],
      );
    }
    const overrides = { ...session.overrides, model, executionSnapshot: snapshot };
    // The neutral runtime renders the owner rules and catalog from the same budgeted content.
    delete (overrides as { system?: unknown }).system;
    return {
      ...session,
      content: snapshot.content as unknown as C,
      overrides: overrides as O,
      snapshot,
    };
  }

  async function prepare(turn: ManagedTurnLike<TExtraBody>): Promise<Session> {
    const pinned = pinOf<C>(options.slug, turn.resumed?.pin);
    if (pinned !== undefined) {
      // A parked turn continuing: what it parked on, resolved again by nothing. A pinned version
      // the app can no longer run fails the turn rather than run something else under its name.
      let resolution = pinnedResolution<C>("harness", options.slug, channel, pinned);
      const applied = apply(pinned.content, turn);
      let decision: Pick<Session, "overrides" | "modelDecision">;
      if (pinned.model !== undefined && pinned.model !== null) {
        const model = pinned.model;
        if (resolution.model !== undefined && (resolution.model.id !== model.id || resolution.model.paidBy !== model.paidBy || resolution.model.source !== model.source)) {
          throw new TypeError(`managedHarness "${options.slug}": this parked turn has inconsistent pinned model decisions.`);
        }
        if (options.resolveModel === undefined) throw new TypeError(`managedHarness "${options.slug}": this parked turn's pinned model requires resolveModel.`);
        resolution = { ...resolution, model };
        decision = { overrides: { ...applied, model: options.resolveModel(model) }, modelDecision: model };
      } else if (pinned.model === null) {
        // This turn used a code model or named slot. Adding resolveModel later must not select
        // a previously unused project model during continuation.
        decision = { overrides: applied, modelDecision: null };
      } else {
        // Old named-slot pins remain usable. An old prompt-only pin cannot prove which model
        // or payer resolveModel used; never resolve the current setting to fill the gap.
        if (options.resolveModel !== undefined && (applied as { model?: unknown }).model === undefined && resolution.model === undefined) {
          throw new TypeError(`managedHarness "${options.slug}": this parked turn has no pinned model decision.`);
        }
        decision = withModel(applied, resolution);
      }
      if (options.execution && pinned.snapshot === undefined) throw new TypeError("A format-1 continuation requires its exact execution snapshot.");
      const session = await execution({ resolution, content: pinned.content, ...decision }, turn, pinned.snapshot);
      keep(turn.sessionId, session);
      return session;
    }
    const caller = options.caller === undefined ? triggerCaller(turn) : options.caller(turn);
    const shapes = await shapesFor(turn.harness, deps.onError);
    const resolution = await deps.resolve<C>({
      kind: "harness",
      slug: options.slug,
      channel,
      stickyKey: options.stickyKey === undefined ? turn.sessionId : options.stickyKey(turn),
      bootstrap: options.bootstrap,
      shapes,
      ...(options.schema === undefined ? {} : { schema: options.schema }),
      ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
      ...(caller === undefined ? {} : { caller }),
    });
    const content = resolution.content ?? options.bootstrap;
    if (content.harnessFormat === 1 && !options.execution) throw new TypeError("harnessFormat:1 requires an owner-installed execution registry.");
    let session: Session;
    try {
      session = { resolution, content, ...withModel(apply(content, turn), resolution) };
    } catch (error) {
      if (content === options.bootstrap || options.execution || currentEvalContext()) throw error;
      // A version the app cannot run never runs: the bootstrap does, and the trace says so.
      const message = `Version ${resolution.number ?? "?"} of harness:${options.slug} cannot run (${error instanceof Error ? error.message : String(error)}); running your bootstrap.`;
      deps.onError(new Error(message), { operation: "managedHarness" });
      session = {
        resolution: { ...resolution, versionId: null, number: null, status: null, mode: "none", content: options.bootstrap, fallback: "invalid", error: message },
        content: options.bootstrap,
        ...withModel(apply(options.bootstrap, turn), resolution),
      };
    }
    session = await execution(session, turn);
    keep(turn.sessionId, session);
    return session;
  }

  /** The tracer of an experiment run of this harness: every turn in the run's trace. */
  function runTracer(): HarnessTracer | undefined {
    const run = evalRunOf("harness", options.slug);
    if (run === undefined || options.trace === false) return undefined;
    let found = runTracers.get(run.runId);
    if (found === undefined) {
      found = deps.harnessTracer({ ...staticTrace, harness: options.slug, ...run.trace });
      runTracers.set(run.runId, found);
      while (runTracers.size > MAX_RUN_TRACERS) {
        const oldest = runTracers.keys().next().value;
        if (oldest === undefined) break;
        runTracers.delete(oldest);
      }
    }
    return found;
  }

  return {
    slug: options.slug,
    channel,
    async turnOptions(turn) {
      const evalContext = currentEvalContext();
      let safeTools: ReturnType<typeof import("./harness/eval-tool-gate.js").safeEvalTools> | undefined;
      if (evalContext?.tools === "safe") {
        const evalRun = currentEvalRun();
        if (evalRun === undefined || !Object.hasOwn(turn, "toolGate")) {
          throw new Error("Safe experiment turns require a Harness that passes toolGate to its turnOptions hook.");
        }
        const { safeEvalTools } = await import("./harness/eval-tool-gate.js");
        safeTools = safeEvalTools(evalRun);
        if (turn.toolGate !== undefined && turn.toolGate !== safeTools.toolGate) {
          throw new Error("A safe experiment run sets the tool gate of this turn. Remove toolGate from the call or pass evalToolGate(run).");
        }
      }
      const typedTurn = turn as ManagedTurnLike<TExtraBody>;
      const attribution = userIdForTurn === undefined || evalContext !== undefined
        ? undefined
        : attributionFor(turn, readTraceUserId(() => userIdForTurn(typedTurn), deps.onError));
      const session = await prepare(typedTurn);
      const run = runTracer();
      const traced = run ?? tracer;
      const traceUserToken = rememberAttribution(turn, attribution);
      const { resolution } = session;
      const decided = {
        metadata: {
          littledb: {
            subject: `harness:${options.slug}`,
            versionId: resolution.versionId,
            number: resolution.number,
            mode: resolution.mode,
            ...(session.snapshot
              ? {
                  executionHash: session.snapshot.executionHash,
                  registryHash: session.snapshot.registryHash,
                  envelopeHash: session.snapshot.envelopeHash,
                  pins: session.snapshot.pins,
                }
              : {}),
          },
        },
        pin: {
          littledb: {
            content: session.content,
            version: versionOf(resolution),
            model: session.modelDecision === null ? null : { ...session.modelDecision },
            ...(session.snapshot ? { snapshot: session.snapshot } : {}),
            ...(traceUserToken === undefined ? {} : { traceUserToken }),
          },
        },
      };

      if (safeTools !== undefined) {
        const { toolGate, observe } = safeTools;
        const onEvent = async (event: HarnessEventLike, context?: HarnessEventContext) => {
          observe(event);
          await traced?.onEvent(event, context);
        };
        return { ...session.overrides, ...decided, toolGate, onEvent };
      }
      if (traced === undefined) return { ...session.overrides, ...decided };
      if (turnUser === undefined || run !== undefined) return { ...session.overrides, ...decided, onEvent: traced.onEvent };
      // The hook belongs to one invocation even when turnOptions calls for a session overlap.
      const scoped = attribution === undefined ? undefined : { sessionId: turn.sessionId, userId: attribution };
      let turnId: string | undefined;
      const onEvent = (event: HarnessEventLike, context?: HarnessEventContext) => {
        if (event.sessionId !== scoped?.sessionId || !event.turnId) return turnUser.run(undefined, () => traced.onEvent(event, context));
        turnId ??= event.turnId;
        return turnUser.run(turnId === event.turnId ? scoped : undefined, () => traced.onEvent(event, context));
      };
      return { ...session.overrides, ...decided, onEvent };
    },
    async session(sessionId) {
      return sessions.get(sessionId) ?? prepare({ sessionId });
    },
    tracer,
    get registry() {
      registry ??= deps.agentWorkflowRegistry({ ...(options.agentWorkflows ?? {}), harness: options.slug });
      return registry;
    },
    evalWorker(workerOptions) {
      return deps.evalWorker({ ...workerOptions, safeRuns: true, subjects: [{ kind: "harness", slug: options.slug }] });
    },
  };
}

export function createManagedWorkflow<C extends Content, TExtraBody>(options: ManagedWorkflowOptions<C, TExtraBody>, deps: Deps): ManagedWorkflow<C, TExtraBody> {
  if (typeof options.slug !== "string" || options.slug.length === 0) throw new TypeError("managedWorkflow needs the workflow's slug.");
  assertWorkflowMemorySubject(options.memory);
  const channel = options.channel ?? "production";
  return {
    slug: options.slug,
    channel,
    bootstrap: options.bootstrap,
    async prepare(prepareOptions = {}) {
      const pinned = prepareOptions.pinned;
      const resolution =
        pinned === undefined
          ? await deps.resolve<C>({
              kind: "workflow",
              slug: options.slug,
              channel,
              ...(prepareOptions.stickyKey === undefined ? {} : { stickyKey: prepareOptions.stickyKey }),
              bootstrap: options.bootstrap,
              shapes: await shapesFor(prepareOptions.workflow ?? options.workflow, deps.onError),
              ...(options.schema === undefined ? {} : { schema: options.schema }),
              ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
              ...(prepareOptions.caller === undefined ? {} : { caller: prepareOptions.caller }),
            })
          : pinnedResolution("workflow", options.slug, channel, pinned);
      const content = resolution.content ?? options.bootstrap;
      const trace = options.trace;
      const { memory, warnings: memoryWarnings } = await readWorkflowMemory(options.memory, {
        extraBody: prepareOptions.extraBody,
        // A workflow reads its own view. A version's sticky key can be a chat ID,
        // which must not also select that chat's unapproved edits.
        session: { id: `run_${randomUUID()}` },
      });
      const memoryMetadata = memory.loaded.map((m) => ({ layer: m.layer, space: m.space, files: Object.keys(m.files).length, ...(m.snapshot === undefined ? {} : { snapshot: m.snapshot }) }));
      return {
        content,
        resolution,
        version: versionOf(resolution),
        memory,
        world<W extends WorldLike>(inner: W): W {
          if (trace === false) return inner;
          // An experiment run of this workflow traces into the run's own trace.
          const run = evalRunOf("workflow", options.slug);
          return deps.tracingWorld(inner, {
            ...(trace ?? {}),
            workflow: options.slug,
            ...(run === undefined ? { resolution } : run.trace),
            ...(memoryMetadata.length === 0 && memoryWarnings === undefined ? {} : {
              metadata: {
                ...(trace === undefined ? {} : trace.metadata),
                ...(memoryMetadata.length === 0 ? {} : { memory: memoryMetadata }),
                ...(memoryWarnings === undefined ? {} : { memoryWarnings }),
              },
            }),
          });
        },
      };
    },
    evalWorker(workerOptions) {
      return deps.workflowEvalWorker({ ...workerOptions, workflow: options.slug });
    },
  };
}

const MODES: readonly string[] = ["live", "trial", "holdout", "none", "pinned"];

/** What names a resolution's version again: kept with a resumed run, or a parked turn's pin. */
function versionOf(resolution: Resolution<unknown>): ManagedWorkflowVersion & Pick<Resolution, "model"> {
  return {
    subjectId: resolution.subjectId,
    versionId: resolution.versionId,
    number: resolution.number,
    status: resolution.status,
    mode: resolution.mode,
    ...(resolution.model === undefined ? {} : { model: { ...resolution.model } }),
  };
}

/**
 * The content and version a parked turn of this harness pinned (`pin.littledb`), or undefined when
 * the turn has no pin of ours. A pin of ours without content is refused.
 */
function pinOf<C>(
  slug: string,
  pin: unknown,
):
  | {
      readonly content: C;
      readonly version?: unknown;
      readonly model?: ResolvedModel | null;
      readonly snapshot?: HarnessExecutionSnapshot;
    }
  | undefined {
  if (!isRecord(pin) || !Object.hasOwn(pin, "littledb")) return undefined;
  const ours = pin.littledb;
  if (!isRecord(ours) || !isRecord(ours.content)) {
    throw new TypeError(
      `managedHarness "${slug}": the version this parked turn was pinned to is not one turnOptions returned.`,
    );
  }
  return {
    content: ours.content as C,
    version: ours.version,
    ...(Object.hasOwn(ours, "snapshot")
      ? { snapshot: ours.snapshot as HarnessExecutionSnapshot }
      : {}),
    ...(Object.hasOwn(ours, "model")
      ? { model: ours.model === null ? null : pinnedModel(ours.model, "harness", slug) }
      : {}),
  };
}

function pinnedModel(value: unknown, kind: "workflow" | "harness", slug: string): ResolvedModel {
  const parsed = ResolvedModelSchema.safeParse(value);
  if (!parsed.success || !isModelId(parsed.data.id)) throw new TypeError(`managed${kind === "workflow" ? "Workflow" : "Harness"} "${slug}": the pinned model decision is invalid.`);
  return parsed.data;
}

/**
 * The resolution a resumed run or a continued turn had, from the `version` kept with it. A pin
 * without one (its source gave none) is traced as `pinned` with no version; one that names a
 * version wrongly is refused, so the run fails rather than being traced as some other version.
 */
function pinnedResolution<C>(
  kind: "workflow" | "harness",
  slug: string,
  channel: string,
  pinned: { readonly content: C; readonly version?: unknown },
): Resolution<C> {
  const base = { kind, slug, channel, content: pinned.content };
  if (pinned.version === undefined) {
    return { ...base, subjectId: null, versionId: null, number: null, status: null, mode: "pinned" };
  }
  const v = pinned.version;
  const nullOr = (value: unknown, type: "string" | "number") => value === null || typeof value === type;
  if (
    !isRecord(v) ||
    !nullOr(v.subjectId, "string") ||
    !nullOr(v.versionId, "string") ||
    !nullOr(v.number, "number") ||
    !nullOr(v.status, "string") ||
    typeof v.mode !== "string" ||
    !MODES.includes(v.mode)
  ) {
    throw new TypeError(
      kind === "workflow"
        ? `managedWorkflow "${slug}": the version this run was pinned to is not one prepare() returned.`
        : `managedHarness "${slug}": the version this parked turn was pinned to is not one turnOptions returned.`,
    );
  }
  return {
    ...base,
    subjectId: v.subjectId as string | null,
    versionId: v.versionId as string | null,
    number: v.number as number | null,
    status: v.status as string | null,
    mode: v.mode as Resolution["mode"],
    ...(Object.hasOwn(v, "model") ? { model: pinnedModel(v.model, kind, slug) } : {}),
  };
}
