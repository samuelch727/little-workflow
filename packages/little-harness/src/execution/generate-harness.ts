import { parsedOutputContext, turnShapeContext } from "./turn-shape.js";
import { attachmentDownload } from "../runtime/attachments.js";
import { agentToolStartId, createAgentTurn } from "../sub-agents/turn.js";
import type { CodeFlowTurn, CodeFlowValue } from "../code-flow/types.js";
import { assertCodeFlowTurnSupported, codeFlowTurnPersistence, runTurnCodeFlow } from "../code-flow/turn.js";
import { HarnessCodeHookError } from "../reviewer-code-hooks.js";
import { latestCodeHookUserText } from "./code-hook-delivery.js";
import { contextInputRequest, recordContextInputUsage } from "../context-policy/calibration.js";
import {
  contextSourceHash, joinContextPreparation, prepareContextView, validateContextPolicy,
  type ContextPreparationAccess, type RebuildContextView,
} from "../context-policy/policy.js";
import type { ContextPolicy, ContextPreparationResult, ContextSourceGeneration, ContextSourceSnapshot } from "../context-policy/types.js";
import { contextOverflowRecovery } from "../context-policy/overflow.js";
import { contextLanguageModel, contextPreparationRebuilder, contextPrepareStep, firstContextStep, resolveContextRuntime } from "../context-policy/prepare.js";
import { listTerminalArtifacts } from "./artifact-list-outcome.js";
import { appendStopCondition, modelStepBudget, snapshotSettingsStepStop, STEP_LIMIT_CLOSING_NOTE } from "./model-step-budget.js";
import { turnStepControls } from "./turn-step-controls.js";
import { snapshotToolBudgetStop, turnToolBudget, turnToolCalls } from "./tool-budget.js";
import {
  generateText,
  type StopCondition,
  type ModelMessage,
  type Output,
  type ToolSet,
  type UIMessage,
} from "ai";
import {
  findModelReplay,
  findSingleCompletedModelReplay,
  findToolReplay,
  type DurableHarnessEvent,
  type ModelReplay,
  type ToolReplay,
} from "../events/durability.js";
import type { HarnessSessionLog, TraceHarnessEventInput } from "../events/occurrence.js";
import {
  createHarnessAppendIdempotencyKey,
  emitHarnessOccurrence,
} from "../events/occurrence.js";
import {
  HarnessInputError,
  HarnessTerminalStageError,
} from "../errors.js";
import { createEventId, createTurnId } from "../ids.js";
import type { ResolvedHarnessMcpGateway } from "../mcp.js";
import { mcpConnectThisStep, mcpToolMetadata } from "../mcp-tool-metadata.js";
import { buildModelMessages, type BuildModelMessagesOptions } from "../runtime/messages.js";
import { abstractToolHiddenWarning, partitionExecutableTools } from "./abstract-tools.js";
import type { ShellTaskScope } from "../runtime/shell-tasks.js";
import { assembleTurnTools, disposePreparedTurn, disposeTurnRuntime, prepareTurnTriggers, turnToolOrigins } from "./turn-tools.js";
import { createTurnToolGate } from "../tool-gate.js";
import { harnessToolExecutionEnd, harnessToolExecutionStart } from "./tool-execution-events.js";
import { wrapToolsWithHarnessContext } from "../runtime/tools.js";
import { resolveTraceOptions } from "../trace/options.js";
import { sanitizeTraceValue } from "../trace/redaction.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import { validateTraceEvent } from "../trace/validate.js";
import type {
  Harness,
  HarnessAgentOptions,
  HarnessEvent,
  HarnessEventContext,
  HarnessEventHandler,
  HarnessEventInput,
  HarnessSandbox,
  HarnessRuntimeOptions,
  HarnessParamsSupplier,
  HarnessSession,
  HarnessToolExecutionContext,
  HarnessTrigger,
  HarnessTurnStart,
  HarnessWarning,
  JsonObject,
  PersistenceError,
  PersistenceStatus,
  PreparedTurn,
} from "../types.js";
import { createArtifactAccessor, createEventedFileWriter } from "./evented-file-writer.js";
import { stableHash } from "../utils/canonical-hash.js";
import {
  durableModelRequest,
  modelCalledEventData,
  modelFailedEventData,
  modelRespondedEventData,
  toolRefsForDurableRequest,
} from "./model-events.js";
import { modelRequestSettings } from "./model-request-settings.js";
import { turnReasoning } from "./turn-reasoning.js";
import { emitMountedFiles } from "./mount-events.js";
import type { HarnessTurnResult, HarnessCompletedResult, HarnessParkedResult } from "./result.js";
import { parkedResultFromSteps, parkedThisStep } from "./park-resume.js";
import { recordWaitingPark, RERUN_STEP_ID, waitingPark } from "./waiting-tools.js";
import { requiredRecords, settleRequiredRecords, type RequiredRecords } from "./required-records.js";
import {
  closeParkedTurn,
  loadParkedTurn,
  parkedTurnDecision,
  requireOrchestration,
  resumedModelMessages,
  resumedWithToolFiles,
  parkedTurnBudgetRef,
  saveParkedTurn,
} from "./parked-turns.js";
import { stageChatMessages, type StageChatMessagesOptions } from "./stage-message.js";
import {
  interruptedModelEvent, savedTurnDecision, turnContinuedEvent, turnRecording, withSavedTurn, type TurnResume,
} from "./continue-turn.js";
import { savedAsParkedTurn, type TurnRecorder } from "./turn-journal.js";
import { stepToolEmitter, toolCallEventData } from "./tool-events.js";
import { uncachedInstructions, withPromptCaching } from "./prompt-caching.js";
import { withTurnMessages } from "./turn-messages.js";
import { withTurnOptions } from "./turn-options.js";
import { assertSnapshotCatalog, bindSnapshotEvents, guardSnapshotInvocation, snapshotConfig, snapshotState, snapshotToolChecks, startCodeSnapshotRun } from "./snapshot-turn.js";
import type { HarnessInbox } from "./inbox.js";
import { logicalTurnBudget, modelInvocationGuard } from "./logical-turn-budget.js";
import { createTurnLimiter, HarnessTurnLimitError, turnLimitCause } from "./turn-limits.js";
import { resolveTurnMemory } from "../memory/turn-memory.js";
import { toolFileAccepts, type ToolFileView } from "../tool-content.js";
import { triggerMetadata } from "./turn-trigger.js";
import { turnParams } from "./turn-params.js";

export type GenerateHarnessOptions<TInput = unknown, TExtraBody = unknown, TOutput = unknown> =
  HarnessAgentOptions & {
    harness: Harness<any, TExtraBody>;
    /** One user message, as plain text. Use this or `messages`, not both. */
    prompt?: string;
    messages?: UIMessage[];
    /** A host-owned file resolver used only for the turn's model requests. */
    downloadFile?: Parameters<typeof generateText>[0]["experimental_download"];
    type?: string;
    input?: TInput;
    session?: string | HarnessSession;
    extraBody?: TExtraBody;
    /** A trusted host's supplier for in-turn session parameter refreshes. */
    refreshParams?: HarnessParamsSupplier;
    output?: Output.Output<TOutput>;
    abortSignal?: AbortSignal;
    /** Awaited at each actual provider invocation; rejection blocks I/O. Requires concrete model handles. */
    beforeInvocation?: () => void | Promise<void>;
    restage?: boolean;
    runId?: string;
    /** How this turn started (a message, a schedule, an API call), for trace readers such as LittleDB. */
    trigger?: HarnessTrigger;
    /** Host-owned trigger check record. Start metadata includes only its summary. */
    triggerRun?: import("../triggers/contract.js").TriggerRunRecord;
    /** The session log (durable event log) this run appends to and replays from. */
    sessionLog?: HarnessSessionLog;
    /**
     * Goes on with this turn of the `session`, which a restart cut off, from its last finished step.
     * It keeps its id, messages, trace and budget, so leave out `prompt`, `type` and `input`.
     * `unfinishedTurns` lists such turns.
     */
    continueTurn?: string;
    onTraceError?: (error: unknown, event: TraceHarnessEventInput) => Promise<void> | void;
    onEvent?: HarnessEventHandler;
    onPersistenceError?: (error: PersistenceError) => void | Promise<void>;
    /** Messages that arrive while the turn runs, read before each model step. See {@link HarnessInbox}. */
    inbox?: HarnessInbox;
    /** Called once the turn's id and its `turnOptions` metadata are known, before it runs. */
    onTurnStart?: (turn: HarnessTurnStart) => void | Promise<void>;
  };

/** Reload the latest canonical UI messages and generation in one authoritative read.
 * Return undefined when the session has been erased.
 */
export type PrepareContextOptions<TInput = unknown, TExtraBody = unknown> =
  Omit<GenerateHarnessOptions<TInput, TExtraBody>, "session" | "inbox" | "runId" | "onTurnStart" | "continueTurn"> & {
    session: string | HarnessSession;
    reload: () => Promise<{ messages: UIMessage[]; generation: ContextSourceGeneration } | undefined>;
  };

type BuiltContext = {
  sessionId: string;
  policy: ContextPolicy;
  request: Awaited<ReturnType<typeof firstContextStep>>;
  runtimeInput: Omit<Parameters<typeof resolveContextRuntime>[0], "runId">;
};

const preparationSkipped = (reason: string): ContextPreparationResult =>
  ({ prepared: false, reason, beforeTokens: 0, pointTokens: null });

/** Prepare a checkpoint through the same request builder as generateHarness. */
export async function prepareContext<TInput = unknown, TExtraBody = unknown>(
  options: PrepareContextOptions<TInput, TExtraBody>,
): Promise<ContextPreparationResult> {
  options.abortSignal?.throwIfAborted();
  validateContextPolicy(options.contextPolicy);
  if (options.contextPolicy === false) return preparationSkipped("policy_off");
  const host = options.harness.config.host;
  const join = (id: string) => joinContextPreparation(host, id, access => reloadPreparationSource(options, id, access));
  const active = join(typeof options.session === "string" ? options.session : options.session.id);
  if (active) return active;

  const built = await executeGenerateHarness(options, undefined, "context");
  if ("prepared" in built) return built;
  const { sessionId, policy, request, runtimeInput } = built;
  const joined = join(sessionId);
  if (joined) return joined;
  const runtime = await resolveContextRuntime({ ...runtimeInput, runId: `prepare:${contextSourceHash(request)}` });
  return prepareContextView({
    ...request, sessionId, policy, runtime, preparationScope: host,
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
    readSource: access => reloadPreparationSource(options, sessionId, access, runtimeInput.model),
  });
}

/** A non-blocking turn keeps the session lock. If that turn later waits for this
 * checkpoint, its mounted request builder can take over instead of waiting on itself.
 */
async function reloadPreparationSource<TInput, TExtraBody>(
  options: PrepareContextOptions<TInput, TExtraBody>,
  sessionId: string,
  access: ContextPreparationAccess,
  expectedModel?: unknown,
): Promise<ContextSourceSnapshot | undefined> {
  type Source = ContextSourceSnapshot | undefined;
  const { signal } = access;
  signal?.throwIfAborted();
  const session = await options.harness.sessions.get(sessionId);
  if (!session) return;

  const latest = async (rebuild: RebuildContextView): Promise<Source> => {
    signal?.throwIfAborted();
    const current = await options.reload();
    signal?.throwIfAborted();
    if (!current) return;
    const view = await rebuild(current.messages);
    return view && { ...view, generation: current.generation };
  };
  const turnId = createTurnId();
  const rebuildWithLock: RebuildContextView = async messages => {
    const { prompt: _prompt, type: _type, input: _input, ...reloadOptions } = options;
    const built = await executeGenerateHarness({
      ...reloadOptions, session: sessionId, messages, ...(signal ? { abortSignal: signal } : {}),
    }, undefined, { lockedTurnId: turnId });
    if ("prepared" in built) return;
    const model = built.runtimeInput.model as { provider?: string };
    const expectedId = expectedModel === undefined ? access.model.modelId : modelName(expectedModel);
    const expectedProvider = expectedModel === undefined ? access.model.providerId
      : (expectedModel as { provider?: string }).provider ?? "unknown";
    if (modelName(model) === expectedId && (model.provider ?? "unknown") === expectedProvider) return built.request;
  };

  return new Promise<Source>((resolve, reject) => {
    let selected = false;
    const select = async (read: () => Promise<Source>) => {
      if (selected) return;
      selected = true;
      stopWatching();
      signal?.removeEventListener("abort", cancel);
      try { resolve(await read()); } catch (error) { reject(error); }
    };
    const cancel = () => { void select(async () => { signal?.throwIfAborted(); return undefined; }); };
    const useWaitingTurn = (rebuild: RebuildContextView) => { void select(() => latest(rebuild)); };
    const stopWatching = access.onWaitingTurn(useWaitingTurn);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) {
      cancel();
      return;
    }
    const waiting = access.waitingTurn();
    if (waiting) {
      useWaitingTurn(waiting);
    } else {
      // An abandoned queue entry releases the lock without loading or building anything.
      void options.harness.config.host.runExclusive(session, { turnId, queueIfBusy: true },
        () => select(() => latest(rebuildWithLock)),
      ).catch(error => select(async () => { throw error; }));
    }
  });
}

type PreparedTurnEvent = Omit<HarnessEvent, "timestamp" | "sessionId"> & { payload?: JsonObject };
type EventModel = Parameters<typeof generateText>[0]["model"] | { provider?: string; modelId?: string };
type StartedModelStep = {
  stepNumber: number;
  callId: string;
  occurrenceId: string;
  model: EventModel;
  startedAt: number;
};
type ToolReplayState = {
  replay: ToolReplay;
  callId?: string;
  occurrenceId: string;
  invocationId?: string | undefined;
  /** The replay comes from the turn's journal, not from the session log. */
  journaled?: true;
};

export function generateHarness<TInput = unknown, TExtraBody = unknown>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, CodeFlowValue> & { codeFlow: CodeFlowTurn },
): Promise<HarnessTurnResult<CodeFlowValue>>;
export function generateHarness<TOutput = string, TInput = unknown, TExtraBody = unknown>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
): Promise<HarnessTurnResult<TOutput>>;
export async function generateHarness<
  TOutput = string,
  TInput = unknown,
  TExtraBody = unknown,
>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
): Promise<HarnessTurnResult<TOutput>> {
  return runGenerateHarness(turnOptions);
}

/**
 * generateHarness, or with `resume`, a turn that continues a parked one from its saved
 * conversation instead of new messages. `resumeParked` is the only caller that passes it.
 */
export async function runGenerateHarness<
  TOutput = string,
  TInput = unknown,
  TExtraBody = unknown,
>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
  resume?: { readonly continuationId: string },
): Promise<HarnessTurnResult<TOutput>> {
  if (turnOptions.continueTurn === undefined) return executeGenerateHarness(turnOptions, resume);
  return withSavedTurn(turnOptions, saved => executeGenerateHarness(turnOptions, { saved }));
}

function executeGenerateHarness<TOutput, TInput, TExtraBody>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
  resume: TurnResume | undefined,
): Promise<HarnessTurnResult<TOutput>>;
function executeGenerateHarness<TInput, TExtraBody>(
  turnOptions: PrepareContextOptions<TInput, TExtraBody>,
  resume: undefined,
  mode: "context" | { lockedTurnId: string },
): Promise<BuiltContext | ContextPreparationResult>;
async function executeGenerateHarness<TOutput, TInput, TExtraBody>(
  turnOptions: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
  resume: TurnResume | undefined,
  mode?: "context" | { lockedTurnId: string },
): Promise<HarnessTurnResult<TOutput> | BuiltContext | ContextPreparationResult> {
  const contextOnly = mode !== undefined;
  const saved = resume !== undefined && "saved" in resume ? resume.saved : undefined;
  const parkedId = resume === undefined ? undefined
    : "saved" in resume ? resume.saved.start.continuationId : resume.continuationId;
  const called = withTurnMessages(turnOptions);
  const session = contextOnly
    ? await called.harness.sessions.get(typeof called.session === "object" ? called.session.id : called.session!)
    : typeof called.session === "object" ? called.session
      : await getOrCreateSession(called.harness, called.session, called.extraBody);
  if (!session) return preparationSkipped("source_revision_changed");
  // The harness's per-turn hook decides this turn's model and prompt, now that its session is known.
  // A continued turn goes on with the prompt it saved when it parked, so its hook gets the pin and
  // metadata it saved too, to decide the same again.
  const hooked = await withTurnOptions(
    called,
    session,
    saved !== undefined
      ? savedTurnDecision(saved)
      : parkedId === undefined
        ? undefined
        : {
            continuationId: parkedId,
            ...(await parkedTurnDecision({
              services: called.harness.config.host.durable,
              session,
              continuationId: parkedId,
            })),
          },
  );
  if (contextOnly && !(hooked.contextPolicy ?? hooked.harness.config.contextPolicy)) {
    return preparationSkipped("policy_off");
  }
  if (contextOnly && (hooked.codeFlow || snapshotState(hooked)?.runFlow)) return preparationSkipped("no_model_request");
  // Only real turns open turn limits and the logical turn budget.
  const limits = createTurnLimiter(
    contextOnly ? undefined : hooked.turnLimits ?? hooked.harness.config.turnLimits,
    hooked.abortSignal,
    modelName(hooked.model ?? hooked.harness.config.model),
  );
  const options = limits.signal === undefined ? hooked : { ...hooked, abortSignal: limits.signal };
  const baseConfig = resolveTurnConfig(options.harness.config, options);
  const snapshot = snapshotState(options);
  // A provider failure can echo data from its request. Keep it out of attachment turn errors.
  let attachmentRead = false;
  // Where the turn keeps its tools' files, once its host prepared it.
  let turnToolFiles: ToolFileView | undefined;
  const downloadFile = contextOnly ? undefined : attachmentDownload(
    options.messages, options.downloadFile, snapshot !== undefined, options.codeFlow !== undefined,
    () => { attachmentRead = true; },
    snapshot !== undefined || options.codeFlow !== undefined ? undefined : () => turnToolFiles,
  );
  if (options.codeFlow) assertCodeFlowTurnSupported(options, baseConfig);
  if (snapshot?.runFlow && (options.codeFlow || options.output || options.inbox || ("connector" in options && options.connector !== undefined)))
    throw new HarnessInputError("Format 3 flows require the pinned code reply route.");
  const codeHooks = snapshot?.codeHooks;
  const protectedCode = codeHooks?.protectsContent ? codeHooks : undefined;
  const reasoning = turnReasoning(called.reasoning, options.reasoning ?? baseConfig.reasoning);
  const turnId = saved?.turn.turnId ?? (typeof mode === "object" ? mode.lockedTurnId : createTurnId());
  const runId = saved?.start.runId ?? options.runId ?? createEventId();
  const durability =
    options.sessionLog ?? baseConfig.sessionLog;
  const onTraceError = options.onTraceError ?? baseConfig.onTraceError;
  const priorEvents = contextOnly ? [] : await durability?.priorEvents?.({ runId }) ?? [];
  // A cut-off turn's journal has its model answers, whatever the log says about them.
  const priorModelEvents = (saved === undefined ? priorEvents : []) as readonly DurableHarnessEvent[];
  const recording = contextOnly ? undefined : turnRecording(baseConfig.host, { sessionId: session.id, turnId }, saved);

  const run = async (): Promise<HarnessTurnResult<TOutput> | BuiltContext | ContextPreparationResult> => {
    const readOnlyDirs = contextOnly ? [...session.getReadOnlyPersistentDirs()] : undefined;
    let config = baseConfig;
    let prepared: PreparedTurn<TExtraBody> | undefined;
    let resolvedMcp: ResolvedHarnessMcpGateway | undefined;
    let turnRuntime: HarnessSandbox | undefined;
    let shellTasks: ShellTaskScope | undefined;
    let stopParamsRefresh: (() => void) | undefined;
    // The turn emitter is built inside the try (it needs `prepared`), but the `finally`
    // that disposes the runtime has to report a disposal failure through it.
    let emitTurnEventForDispose:
      | ((event: PreparedTurnEvent) => Promise<void>)
      | undefined;
    let turnFailed = false;
    // AI SDK deliberately swallows callback failures in its notify helper. Keep the
    // first failed required append from a step or tool callback local, so no tool runs
    // unrecorded and the completed model call cannot be mistaken for a successful turn.
    const records = requiredRecords<PreparedTurnEvent>();
    let callbackSequence = 0;
    let lastStartedModelStep: StartedModelStep | undefined;
    let currentModelStepNumber: number | undefined;
    let recorder: TurnRecorder | undefined;
    let stepControls: ReturnType<typeof turnStepControls> | undefined;
    const modelSteps = new Map<number, StartedModelStep>();
    const modelToolPositions = new Map<
      string,
      Readonly<{ modelStepId: string; sequenceIndex: number }>
    >();
    const nextModelToolSequenceByStep = new Map<number, number>();
    const toolOccurrences = new Map<string, string>();
    const toolReplayStates = new Map<string, ToolReplayState>();
    /** Recorded model tool calls this run has replayed or run again, so no other call takes them. */
    const claimedReplays = new Set<string>();
    const nextCallbackSequence = () => {
      callbackSequence += 1;
      return callbackSequence;
    };
    try {
      if (!contextOnly) {
        // In the session's turn, so a turn waiting behind another doesn't announce itself first.
        await options.onTurnStart?.({
          sessionId: session.id,
          turnId,
          ...(options.turnMetadata === undefined ? {} : { metadata: options.turnMetadata }),
        });
        limits.start();
        startCodeSnapshotRun(options, limits.deadlineAtMs(), priorModelEvents.length > 0, { turnId, runId });
        if (protectedCode || codeHooks?.hostPhase) codeHooks?.start({
          signal: options.abortSignal,
          deadlineAtMs: limits.deadlineAtMs() ?? Infinity,
          latestUserText: () => latestCodeHookUserText(options.messages),
        });
        await setSessionState(session, "running");
      }
      const memoryDiagnostics: HarnessEventInput[] = [];
      config = await resolveTurnMemory(baseConfig, {
        session: { id: session.id },
        turnId,
        extraBody: options.extraBody,
        abortSignal: options.abortSignal,
        ...(options.turnMetadata === undefined ? {} : { metadata: options.turnMetadata }),
      }, memoryDiagnostics);
      prepared = await config.host.prepareTurn({
        session,
        turnId,
        persistentDirs: config.persistentDirs,
        extraBody: options.extraBody,
      });
      turnToolFiles = {
        // An execution snapshot or a code flow keeps no tool files: its model gets the fixed line.
        store: snapshot === undefined && options.codeFlow === undefined ? prepared.toolFiles : undefined,
        accepts: toolFileAccepts({ host: prepared.toolFileInput, option: config.toolFileInput, model: config.model }),
      };
      options.abortSignal?.throwIfAborted();
      const orchestration = prepared.orchestration ?? config.host.durable;
      const checkInvocation = async (preparing: boolean) => {
        records.throwIfFailed();
        options.abortSignal?.throwIfAborted();
        await options.beforeInvocation?.();
        await guardSnapshotInvocation(options, preparing);
        records.throwIfFailed();
        options.abortSignal?.throwIfAborted();
      };
      const beforeInvocation = () => checkInvocation(false);
      const beforePrepare = snapshot?.boundaryAuthority ? () => checkInvocation(true) : undefined;
      // Before the host adds its own tools to the installed ones.
      const toolChecks = snapshotToolChecks(options);
      const budget = contextOnly ? undefined : await logicalTurnBudget({ modelBilling: config.host.modelBilling?.bind(config.host), withModelAttempt: config.host.withModelAttempt?.bind(config.host), limits: options.turnLimits ?? config.turnLimits, services: orchestration, sessionId: session.id, runId, priorEvents, beforeInvocation, ...(beforePrepare ? { beforePrepare } : {}), resumed: resume !== undefined, interrupted: saved !== undefined, budgetRef: saved !== undefined ? saved.start.budgetRef : parkedId === undefined ? undefined : await parkedTurnBudgetRef({ services: orchestration, session, continuationId: parkedId }), ...(options.abortSignal ? { signal: options.abortSignal } : {}) });

      const traceOptions = resolveTraceOptions(config.trace, options.trace);
      const warnings: HarnessWarning[] = [];
      const emitTurnEvent = async (event: PreparedTurnEvent, context?: HarnessEventContext) => {
        if (contextOnly) return;
        return emitHarnessEvent(
          prepared!,
          session,
          withTurnId(event, turnId),
          traceOptions,
          nextCallbackSequence,
          options,
          { runId, durability, onTraceError },
          context,
        );
      };
      emitTurnEventForDispose = emitTurnEvent;
      const commitTerminalPersistence = async () => {
        try {
          return await (snapshot?.capabilities?.commitAttachedMemory?.()
            ?? prepared!.commitPersistentDirs({ emit: emitTurnEvent }));
        } catch (cause) {
          throw new HarnessTerminalStageError("persistence", { cause });
        }
      };
      const reportTerminalPersistence = async (persistence: PersistenceStatus): Promise<void> => {
        if (persistence.status !== "failed") return;
        try {
          const error: PersistenceError = { session, failedCommits: persistence.failedCommits };
          await config.onPersistenceError?.(error);
          await options.onPersistenceError?.(error);
        } catch (cause) {
          throw new HarnessTerminalStageError("persistence", { cause });
        }
      };
      let agentTurn: ReturnType<typeof createAgentTurn<TExtraBody>> | undefined;
      const emitSessionCompleted = async (context?: HarnessEventContext): Promise<void> => {
        const subAgentUsage = agentTurn?.usage();
        try {
          await emitTurnEvent({
            type: "harness.session.completed",
            turnId,
            payload: { sessionId: session.id, turnId, ...(subAgentUsage === undefined ? {} : { subAgentUsage }) },
            ...(subAgentUsage === undefined ? {} : { metadata: { subAgentUsage } }),
          }, context);
        } catch (cause) {
          throw new HarnessTerminalStageError("session_completed", { cause });
        }
      };
      const setIdle = async (): Promise<void> => {
        try {
          await setSessionState(session, "idle");
        } catch (cause) {
          throw new HarnessTerminalStageError("session_status", { cause });
        }
      };
      const listArtifacts = () => listTerminalArtifacts(session, warnings);
      const agentFiles = createEventedFileWriter(prepared.files, emitTurnEvent, {
        defaultSource: "agent",
        traceOptions,
      });
      const resumed = saved !== undefined
        ? savedAsParkedTurn(saved)
        : parkedId === undefined
          ? undefined
          : await loadParkedTurn({
              services: requireOrchestration(orchestration),
              session,
              continuationId: parkedId,
            });
      const shapeContext = snapshot?.runFlow || options.codeFlow ? undefined : turnShapeContext(
        config.inputTypes,
        resumed?.type ?? (options.messages === undefined ? options.type : undefined),
        options.output,
      );
      const parsed = (output: unknown, text: string) => shapeContext === undefined || protectedCode
        ? undefined : parsedOutputContext(output, text, traceOptions);
      const startedMetadata = protectedCode ? undefined : triggerMetadata(options.trigger, options.triggerRun);
      const agentParentEventId = saved?.start.parentEventId ?? createEventId();
      await emitTurnEvent(saved !== undefined ? turnContinuedEvent(saved) : {
        type: "harness.session.started",
        eventId: agentParentEventId,
        turnId,
        payload: { sessionId: session.id, turnId },
        ...(startedMetadata === undefined ? {} : { metadata: startedMetadata }),
      }, shapeContext);
      for (const diagnostic of memoryDiagnostics) {
        await emitTurnEvent(diagnostic);
      }
      if (snapshot?.runFlow || options.codeFlow) {
        if (snapshot?.runFlow) {
          await (beforePrepare ?? beforeInvocation)();
          if (snapshot.capabilities && (!snapshot.boundaryAuthority || snapshot.capabilities.hasMemory))
            await snapshot.capabilities.mountMemory(turnId, emitTurnEvent);
        }
        const beforeDelivery = async () => {
          await emitSessionCompleted();
          await setIdle();
        };
        const reply = snapshot?.runFlow
          ? await snapshot.runFlow({ turnId, runId }, options.input === undefined ? latestCodeHookUserText(options.messages) ?? null : options.input,
            options.abortSignal, beforeDelivery, turnToolBudget(config.workflowBudgets, warnings))
          : await runTurnCodeFlow(options.codeFlow!, {
            runId, caller: { sessionId: session.id, turnId }, signal: options.abortSignal,
            beforeUse: beforeInvocation, beforeDelivery, emit: emitTurnEvent,
          });
        return {
          status: "completed", text: reply.text, output: reply.output as TOutput, session,
          artifacts: [], trace: prepared.trace, persistence: codeFlowTurnPersistence,
          commitManual: async () => codeFlowTurnPersistence, warnings,
        };
      }
      if (snapshot?.capabilities && (!snapshot.boundaryAuthority || snapshot.capabilities.hasMemory)) {
        await (beforePrepare ?? beforeInvocation)();
        await snapshot.capabilities.mountMemory(turnId, emitTurnEvent, saved?.folders);
      }
      await prepared.loadPersistentDirs({ emit: emitTurnEvent, changes: saved?.folders });

      // Abstract tools (declared without an execute) are structural placeholders that become live
      // only on a connector that implements them; they must never be offered to the model on a
      // plain run. Filter them here so the documented rule holds for generateHarness too, mirroring
      // the connector loader's resolveConnectorTools behavior.
      const { executable: modelTools, hidden: hiddenAbstractTools } =
        partitionExecutableTools(config.tools as ToolSet);
      for (const hiddenTool of Object.keys(hiddenAbstractTools)) {
        warnings.push(abstractToolHiddenWarning(hiddenTool));
      }
      // Durable refs for the hidden abstract tools, in the same shape `durableModelRequest` records.
      // Threaded into `findModelReplay` so it can reconstruct a pre-abstract-filter recording's hash.
      const hiddenAbstractToolRefs = toolRefsForDurableRequest(hiddenAbstractTools);

      if (!contextOnly && config.mcp !== undefined && options.prepareStep === undefined) {
        const replayedOutput = replayedSimpleModelOutput<TOutput>(
          findSingleCompletedModelReplay(priorModelEvents),
          options.output,
        );
        if (replayedOutput !== undefined) {
          const persistence = await commitTerminalPersistence();
          await reportTerminalPersistence(persistence);

          await emitSessionCompleted(parsed(replayedOutput.output, replayedOutput.text));
          await setIdle();

          return {
            status: "completed",
            text: replayedOutput.text,
            output: replayedOutput.output,
            session,
            artifacts: await listArtifacts(),
            trace: prepared.trace,
            persistence,
            commitManual: createManualCommit(prepared, session, emitTurnEvent, options),
            warnings,
          };
        }
      }

      const triggers = await prepareTurnTriggers(config.triggers, prepared, options.toolGate, snapshot);
      const { stop, ...paramsContext } = turnParams({
        sessionId: session.id, turnId, extraBody: options.extraBody, supplier: options.refreshParams,
        abortSignal: options.abortSignal, beforeInvocation,
        emit: event => emitTurnEvent(event, traceOptions.enabled ? undefined : { traceDisabled: true }),
      });
      stopParamsRefresh = stop;
      const assembled = await assembleTurnTools({
        config,
        authorizeHumanInput: snapshot === undefined || config.humanInput === undefined
          ? undefined
          : snapshot.capabilities?.humanInput ?? beforeInvocation,
        baseTools: modelTools,
        guardStepTools: options.toolGate !== undefined,
        triggerTools: triggers.tools,
        session,
        turnId,
        orchestration,
        taskControlMode: prepared.taskControlMode,
        shellTaskRecords: recording?.shellTasks,
        abortSignal: options.abortSignal,
        files: prepared.files,
        hostDataDir: prepared.dataDir,
        hostDataFs: prepared.dataFs,
        extraBody: options.extraBody,
        paramsContext,
        emit: emitTurnEvent,
        onMcpWarning: (warning) => { warnings.push(warning); },
      });
      resolvedMcp = assembled.mcp;
      assertSnapshotCatalog(snapshot, assembled.turnTools);
      await bindSnapshotEvents(options, emitTurnEvent, saved !== undefined);
      const resolvedSkills = snapshot ? snapshot.registry.skills(snapshot.snapshot) : assembled.resolvedSkills;
      const turnTools = assembled.turnTools;
      const turnToolGate = options.toolGate === undefined
        ? undefined
        : createTurnToolGate(options.toolGate, turnToolOrigins(assembled, modelTools));
      warnings.push(...assembled.warnings);
      if (!contextOnly) await prepared.stageSkills(resolvedSkills);

      if (contextOnly && config.chat?.stageMessage && options.messages?.some(message =>
        message.parts.some(part => part.type === "file"))) {
        const staged = new Set((await session.status()).stagedMessageIds);
        if (options.restage || options.messages.some(message =>
          message.parts.some(part => part.type === "file") && !staged.has(message.id))) {
          return preparationSkipped("attachments_need_staging");
        }
      }
      const staging = !protectedCode && options.messages && resumed === undefined
        ? await stageChatMessages(
            stageOptions(options.messages, session, agentFiles, emitTurnEvent, config, options),
          )
        : { notices: [], stagedMessageIds: [], stripStagedFileParts: false };

      const built = resumed !== undefined
        ? await resumedWithToolFiles(resumedModelMessages(resumed, config), turnToolFiles)
        : await buildModelMessages({
            harness: options.harness,
            config,
            session,
            files: agentFiles,
            persistentDirIndex: prepared.persistentDirIndex?.bind(prepared),
            stagingNotices: staging.notices,
            stripStagedFileParts: staging.stripStagedFileParts,
            resolvedSkills: snapshot ? [] : resolvedSkills,
            toolFiles: turnToolFiles,
            ...messageInputOptions(options),
          });
      // A resumed attached-memory turn renders memory again from its fresh checkout.
      const parkedSystem = built.system;
      if (snapshot?.capabilities && (resumed === undefined || snapshot.registry.hasAttachedMemory) && snapshot.capabilities.hasMemory) {
        const memory = await snapshot.capabilities.renderMemory();
        // The index is about to be saved and traced, and loading it took a while.
        await beforeInvocation();
        if (memory.text) built.system = [built.system, memory.text].filter(Boolean).join("\n\n");
        warnings.push(...memory.warnings);
      }
      warnings.push(...built.warnings);
      if (saved === undefined) await emitMountedFiles(prepared.files, emitTurnEvent, { persistentDirs: config.persistentDirs });
      if (!protectedCode) {
        recorder = await recording?.begin({
          prepared, persistentDirs: config.persistentDirs, snapshot,
          start: {
            runId, parentEventId: agentParentEventId,
            system: snapshot?.registry.hasAttachedMemory ? parkedSystem : built.system,
            messages: built.messages,
            type: resumed?.type ?? options.type,
            pin: options.turnPin,
            metadata: options.turnMetadata,
            budgetRef: budget?.ref,
            agentPins: resumed?.agentPins,
            continuationId: parkedId,
          },
          pinOf: toolCallId => agentTurn?.pins([toolCallId])[0],
          onFailure: error => records.fail({ laterStep: false, error }),
        });
      }

      const toolFiles = createEventedFileWriter(prepared.files, emitTurnEvent, {
        defaultSource: "tool",
        traceOptions,
      });
      const toolContext: HarnessToolExecutionContext<TExtraBody> = {
        ...turnToolBudget(config.workflowBudgets, warnings),
        ...paramsContext,
        session,
        files: toolFiles,
        artifacts: createArtifactAccessor(toolFiles, session.artifacts),
        ...(turnToolGate === undefined ? {} : {
          turnToolGate,
          emitStepTool: stepToolEmitter(emitTurnEvent, prepared.files, traceOptions),
        }),
        toolReplay: {
          get: (toolCallId) => toolCallId === undefined ? undefined : toolReplayStates.get(toolCallId),
        },
        toolFileView: turnToolFiles,
      };
      const controls = stepControls = turnStepControls({
        enabled: !contextOnly, registry: snapshot?.registry,
        progressCheck: options.progressCheck ?? config.progressCheck, model: config.model, models: config.models,
        limits, turnLimits: options.turnLimits ?? config.turnLimits, budget,
        workflowStepLimit: config.workflowBudgets.maxModelSteps, authoredWorkflowStepLimit: config.authoredWorkflowStepLimit,
        beforeInvocation, trace: traceOptions, emit: emitTurnEvent,
      });
      const { closing } = controls;
      toolContext.beforeInvocation = controls.beforeToolInvocation;
      if (prepared.emitTriggerEvent && !protectedCode && !triggers.testOnly) {
        const emit = prepared.emitTriggerEvent;
        toolContext.emitTriggerEvent = async (name, data, occurrenceKey) => {
          await beforeInvocation();
          await emit(name, data, occurrenceKey);
        };
        toolContext.emit = (name, data) => toolContext.emitTriggerEvent!(name, data);
      }
      if (options.extraBody !== undefined) {
        toolContext.extraBody = options.extraBody;
      }
      if (options.abortSignal !== undefined) {
        toolContext.abortSignal = options.abortSignal;
      }
      if (assembled.ask !== undefined) {
        toolContext.ask = assembled.ask;
      }
      const toolResultSpooling =
        options.toolResultSpooling !== undefined
          ? options.toolResultSpooling
          : config.toolResultSpooling;
      if (protectedCode) {
        toolContext.toolResultSpooling = false;
      } else if (toolResultSpooling !== undefined) {
        toolContext.toolResultSpooling = toolResultSpooling;
      }
      const runtimeToolContext: HarnessToolExecutionContext<TExtraBody> = {
        ...toolContext,
        files: prepared.files,
        artifacts: createArtifactAccessor(prepared.files, session.artifacts),
      };
      const runtime = await prepared.createSandbox({
        ...runtimeOptions(config, options, turnTools),
        toolContext: runtimeToolContext,
        runtimeToolReplay: {
          find: (candidate) => findToolReplay(priorEvents as readonly DurableHarnessEvent[], candidate),
        },
        emit: emitTurnEvent,
        emitToolEvents: false,
        traceOptions,
      });
      turnRuntime = runtime;
      shellTasks = assembled.shellTasks;
      agentTurn = snapshot !== undefined ? undefined : createAgentTurn({
        config, model: config.model, tools: modelTools, activeTools: options.activeTools,
        budget, limits: options.turnLimits ?? config.turnLimits,
        journal: (prepared.orchestration ?? config.host.durable)?.agentJournal,
        sessionId: session.id, turnId, runId: budget?.ref.originRunId ?? runId,
        parentEventId: agentParentEventId, beforeInvocation, trace: traceOptions, continuationPins: resumed?.agentPins,
        emit: event => emitTurnEvent({ ...event, payload: { runId: event.occurrenceId, status: event.metadata?.status, usage: event.metadata?.usage } }),
        emitTool: event => records.record(() => emitTurnEvent(event)),
        checkMemoryTool: prepared.checkMemoryTool,
      });
      const tools = wrapToolsWithHarnessContext(
        toolsForModel(turnTools, runtime, config.runtime, shellTasks),
        toolContext,
        modelToolPositions,
        records,
        toolReplayStates,
        toolChecks?.disclose,
        beforePrepare && (name => controls.beforeToolInvocation(toolChecks?.asksBeforeActing(name) ? beforePrepare : undefined)),
        prepared.checkMemoryTool,
        agentTurn?.invocation,
        snapshot?.capabilities?.withMemoryToolInvocation,
        recorder,
      );
      const toolCalls = turnToolCalls(toolContext);
      if (saved !== undefined && recorder !== undefined) toolCalls.restore(recorder.rerunCalls);

      const prepareAuthorStep = reasoning.capturePrepareStep(options.prepareStep);
      const prepareStep = runtimeAwarePrepareStep(
        agentTurn?.trackPrepare(prepareAuthorStep) ?? prepareAuthorStep,
        built.system,
        runtime,
        options.activeTools,
        snapshot !== undefined,
      );
      const modelAbortController = new AbortController();
      const modelAbortSignal = options.abortSignal === undefined
        ? modelAbortController.signal
        : AbortSignal.any([options.abortSignal, modelAbortController.signal]);
      const inbox = controls.prepareInbox(guardedModelPrepareStep(prepareStep, records), options.inbox, {
        messages: built.messages, instructions: built.system, tools, signal: modelAbortSignal,
      });
      if (saved === undefined || recorder === undefined) await inbox.restore({ stepNumber: 0, at: built.messages.length });
      else inbox.takeOver(recorder.savedArrivals(), saved.asked(saved.answered) ? saved.answered : undefined);
      const invocationGuard = budget ?? modelInvocationGuard({ beforeInvocation, ...(beforePrepare ? { beforePrepare } : {}),
        requireConcrete: options.beforeInvocation !== undefined || snapshot !== undefined, ...(options.abortSignal ? { signal: options.abortSignal } : {}) });
      const system = !snapshot && prepareStep === undefined
        ? runtimeSystem(built.system, runtime, options.activeTools)
        : built.system;
      const contextPolicy = options.contextPolicy ?? config.contextPolicy;
      const turnModel = contextPolicy ? contextLanguageModel(config.model) : config.model;
      const guardedModel = contextPolicy ? invocationGuard.wrapModel(turnModel) : undefined;
      const summaryModel = config.contextSummaryModel;
      const contextRuntimeInput = {
        ...(config.host.contextCompaction ? { host: config.host.contextCompaction } : {}),
        sessionId: session.id, model: turnModel, fallbackScope: config.host, beforeSummary: beforeInvocation,
        ...(typeof config.model !== "string" && guardedModel ? { localSummaryModel: guardedModel } : {}),
        ...(!config.host.contextCompaction && contextPolicy && contextPolicy.summaryModel !== "same" &&
          typeof summaryModel === "object" && summaryModel ? { contextSummaryModel: invocationGuard.wrapModel(summaryModel) } : {}),
        ...(config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }),
      };
      if (contextOnly && contextPolicy) {
        const request = await firstContextStep({
          model: guardedModel ?? turnModel, system, tools, messages: built.messages,
          prepareStep: inbox.prepareStep,
        });
        return { sessionId: session.id, policy: contextPolicy, request, runtimeInput: contextRuntimeInput };
      }
      const contextRuntime = contextPolicy ? await resolveContextRuntime({ ...contextRuntimeInput, runId }) : undefined;
      let contextStep = 0;
      const contextInputs = new Map<number, ReturnType<typeof contextInputRequest>>();
      const projectedPrepareStep = contextRuntime ? contextPrepareStep({
        prepareStep: inbox.prepareStep, policy: contextPolicy, runtime: contextRuntime,
        sessionId: session.id, system, tools, preparationScope: config.host,
        rebuildPreparation: contextPreparationRebuilder({
          model: guardedModel ?? turnModel, system, tools, prepareStep,
          stagingNotices: staging.notices, stagedIds: async () => (await session.status()).stagedMessageIds ?? [],
          toolFiles: turnToolFiles,
        }),
        onPrepared: (stepNumber, request) => {
          contextStep = stepNumber;
          contextInputs.set(stepNumber, contextInputRequest(contextRuntime, session.id, request));
        },
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      }) : inbox.prepareStep;
      const guardedPrepareStep = invocationGuard.wrapPrepareStep(projectedPrepareStep);
      const recoverContext = contextRuntime ? contextOverflowRecovery({
        runtime: contextRuntime, policy: contextPolicy, sessionId: session.id,
        onRetry: request => contextInputs.set(contextStep, contextInputRequest(contextRuntime, session.id, request)),
        onLearnedLimit: limit => emitTurnEvent({
          type: "harness.context.learned_limit", stepId: stepIdFor(contextStep), payload: limit, metadata: limit,
        }),
      }) : undefined;
      const turnPrepareStep: typeof guardedPrepareStep = async event => {
        const result = await guardedPrepareStep(event);
        const preparedStep = recoverContext && result?.model ? { ...result, model: recoverContext(result.model) } : result;
        return closing.reason() === undefined ? preparedStep : { ...preparedStep, toolChoice: "none" };
      };
      const outputSpec = options.output ?? (built.output as Output.Output<TOutput> | undefined);
      const canProbeReplay = options.prepareStep === undefined && !contextPolicy && priorModelEvents.length > 0;
      const probeReplay = (closingStep = false) => {
        const messages = inbox.withArrived(built.messages);
        const replay = findModelReplay(
          priorModelEvents,
          durableModelRequest({
            stepNumber: 1,
            callId: "replay_probe",
            model: config.model,
            system,
            messages: closingStep ? [...messages, { role: "user", content: STEP_LIMIT_CLOSING_NOTE }] : messages,
            tools,
            files: prepared!.files,
            traceOptions,
            settings: modelRequestSettings(closingStep ? { ...options, toolChoice: "none" } : options),
          }),
          hiddenAbstractToolRefs,
        );
        return replayedSimpleModelOutput<TOutput>(replay, outputSpec);
      };
      const ordinaryReplay = canProbeReplay ? probeReplay() : undefined;
      // A resumed run can spend the logical turn's final attempt on its first step.
      const closingReplay = ordinaryReplay === undefined && canProbeReplay && controls.logicalClosing
        ? probeReplay(true) : undefined;
      const replayedOutput = ordinaryReplay ?? closingReplay;
      if (replayedOutput !== undefined) {
        const persistence = await commitTerminalPersistence();
        await reportTerminalPersistence(persistence);

        await disposeTurnRuntime(turnRuntime, emitTurnEvent);
        turnRuntime = undefined;
        await emitSessionCompleted(parsed(replayedOutput.output, replayedOutput.text));
        await setIdle();

        return {
          status: "completed",
          ...(closingReplay === undefined ? {} : { stopReason: "step-limit" as const }),
          text: replayedOutput.text,
          output: replayedOutput.output,
          session,
          artifacts: await listArtifacts(),
          trace: prepared.trace,
          persistence,
          commitManual: createManualCommit(prepared, session, emitTurnEvent, options),
          warnings,
        };
      }
      let softStopReason: "step-limit" | "stop-condition" | undefined;
      const explicitSnapshot = snapshot?.registry.stepPolicy === "explicit";
      const snapshotWorkflowSteps = explicitSnapshot ? snapshot.registry.workflowStepLimit : undefined;
      const toolBudgetStop = explicitSnapshot ? snapshotToolBudgetStop(config.workflowBudgets.maxToolCallsPerTurn) : undefined;
      const settingsStop = explicitSnapshot
        ? snapshotSettingsStepStop(config.host.snapshotSettingsStepLimit, limits.maxSteps, snapshotWorkflowSteps) : undefined;
      const stopWhen = appendStopCondition(
        appendStopCondition(appendStopCondition(options.stopWhen, settingsStop?.stopWhen), toolBudgetStop?.stopWhen),
        controls.stopWhen,
      );
      const turnStopWhen = stopWhenWithPark(
        stopWhen,
        limits.stopWhen,
        reason => { softStopReason = reason; },
        explicitSnapshot ? snapshotWorkflowSteps : controls.maxModelSteps,
        (event) => assembled.mcpConnectRequested() || mcpConnectThisStep(turnTools, event.steps),
      );
      const turnModelHandle = recoverContext && guardedModel ? recoverContext(guardedModel) : invocationGuard.wrapModel(config.model);
      let result: Awaited<ReturnType<typeof callGenerateText>>;
      try {
        result = await callGenerateText({
          promptCaching: config.promptCaching !== false,
          model: turnModelHandle,
          system,
          messages: built.messages,
          downloadFile,
          tools,
          output: outputSpec,
          temperature: options.temperature,
          maxOutputTokens: config.maxOutputTokens,
          abortSignal: modelAbortSignal,
          stopWhen: recorder?.stopWhen(turnStopWhen) ?? turnStopWhen,
          prepareStep: recorder?.prepareStep(reasoning.prepareStep(turnPrepareStep), {
            model: turnModelHandle, arrivals: inbox.arrivals, closing, toolCalls,
            interrupted: attempt => emitTurnEvent(interruptedModelEvent(attempt)),
            beforeSavedAnswer: snapshot?.capabilities && beforeInvocation,
          }) ?? reasoning.prepareStep(turnPrepareStep),
          toolChoice: options.toolChoice,
          activeTools: options.activeTools,
          providerOptions: options.providerOptions,
          headers: options.headers,
          maxRetries: options.maxRetries,
          onStepStart: (event) => records.record(async () => {
          records.throwIfFailed();
          const stepNumber = eventStepNumber(event);
          agentTurn?.trackStep(stepIdFor(stepNumber), event);
          currentModelStepNumber = stepNumber;
          if (protectedCode) return;
          const model = eventModel(event, config.model);
          const eventSystemValue = eventSystem(event, system);
          const eventMessagesValue = eventMessages(event, built.messages);
          const eventToolsValue = eventTools(event, tools);
          const settings = modelRequestSettings(options, event);
          const recorded = recorder?.modelEventIds(stepNumber);
          if (recorded !== undefined && recorder?.playsBack(stepNumber)) {
            modelSteps.set(stepNumber, { stepNumber: stepNumber + 1, ...recorded, model, startedAt: Date.now() });
            return;
          }
          const stepReplay = findModelReplay(
            priorModelEvents,
            durableModelRequest({
              stepNumber: stepNumber + 1,
              callId: "replay_probe",
              model,
              system: eventSystemValue,
              messages: eventMessagesValue,
              tools: eventToolsValue,
              files: prepared!.files,
              traceOptions,
              settings,
            }),
            hiddenAbstractToolRefs,
          );
          const inflightReplay = stepReplay.kind === "inflight" ? stepReplay : undefined;
          const callId = inflightReplay?.callId ?? recorded?.callId ?? createEventId();
          const occurrenceId =
            inflightReplay === undefined
              ? recorded?.occurrenceId ?? createEventId()
              : modelOccurrenceIdFor(priorModelEvents, inflightReplay.callId) ?? createEventId();
          lastStartedModelStep = {
            stepNumber: inflightReplay?.turn ?? stepNumber + 1,
            callId,
            occurrenceId,
            model,
            startedAt: Date.now(),
          };
          modelSteps.set(stepNumber, lastStartedModelStep);
          if (inflightReplay !== undefined) {
            return;
          }
          const eventData = await modelCalledEventData({
            callId,
            stepNumber: stepNumber + 1,
            model,
            system: eventSystemValue,
            messages: eventMessagesValue,
            tools: eventToolsValue,
            files: prepared!.files,
            traceOptions,
            settings,
          });
          await emitTurnEvent({
            type: "harness.model.called",
            occurrenceId,
            stepId: stepIdFor(stepNumber),
            payload: eventData.payload,
            metadata: eventData.metadata,
          });
          await options.inbox?.modelRequested?.({ stepNumber, occurrenceId });
        }),
          onStepEnd: async (event) => {
            const stepNumber = eventStepNumber(event);
            records.throwIfFailed();
            if (protectedCode) return;
            if (recorder?.hasEvents(stepNumber)) {
              controls.completed(event, true);
              return;
            }
            const started = modelSteps.get(stepNumber) ?? {
              stepNumber: stepNumber + 1,
              callId: createEventId(),
              occurrenceId: createEventId(),
              model: eventModel(event, config.model),
              startedAt: Date.now(),
            };
            modelSteps.set(stepNumber, started);
            let eventToRetry: PreparedTurnEvent | undefined;
            try {
              const eventData = await modelRespondedEventData({
                callId: started.callId,
                stepNumber: stepNumber + 1,
                model: eventModel(event, config.model),
                result: event,
                text: eventText(event),
                reasoning: reasoning.responded(stepNumber, event),
                files: prepared!.files,
                traceOptions,
              });
              eventToRetry = {
                type: "harness.model.responded",
                occurrenceId: started.occurrenceId,
                stepId: stepIdFor(stepNumber),
                payload: eventData.payload,
                metadata: eventData.metadata,
              };
              if (!hasPriorEvent(started.occurrenceId, "harness.model.responded")) await emitTurnEvent(eventToRetry);
              const contextInput = contextInputs.get(stepNumber);
              if (contextRuntime && contextInput) await recordContextInputUsage(contextRuntime, contextInput, event, modelAbortSignal);
              await options.inbox?.modelResponded?.({ stepNumber, occurrenceId: started.occurrenceId });
              controls.completed(event);
            } catch (error) {
              const terminalError = error instanceof HarnessTerminalStageError
                ? error
                : new HarnessTerminalStageError("model_responded", { cause: error });
              if (!isFinalModelResponse(event)) {
                modelAbortController.abort();
              }
              records.fail({
                stepNumber,
                ...(eventToRetry === undefined ? {} : { event: eventToRetry }),
                laterStep: false,
                error: terminalError,
              });
              throw terminalError;
            }
        },
        onToolExecutionStart: (toolEvent) => records.recordToolStart(toolEvent.toolCall.toolCallId, async () => {
          const event = harnessToolExecutionStart(toolEvent, currentModelStepNumber);
          const stepNumber = eventStepNumber(event);
          const sequenceIndex = nextModelToolSequenceByStep.get(stepNumber) ?? 0;
          nextModelToolSequenceByStep.set(stepNumber, sequenceIndex + 1);
          // Before the first model step, a continued turn runs again the calls that waited in `ask`.
          const modelStepId = currentModelStepNumber === undefined ? RERUN_STEP_ID : stepIdFor(stepNumber);
          modelToolPositions.set(event.toolCall.toolCallId, Object.freeze({ modelStepId, sequenceIndex }));
          if (recorder !== undefined) {
            const occurrenceId = recorder.toolOccurrenceId(modelStepId, event.toolCall.toolCallId);
            toolOccurrences.set(event.toolCall.toolCallId, occurrenceId);
            const replay = recorder.toolReplay(modelStepId, event.toolCall.toolCallId);
            if (replay.kind !== "none") {
              toolReplayStates.set(event.toolCall.toolCallId, {
                replay, callId: event.toolCall.toolCallId, occurrenceId, invocationId: occurrenceId, journaled: true,
              });
              return;
            }
          }
          const replay = toolReplayForEvent(priorEvents as readonly DurableHarnessEvent[], event, claimedReplays);
          const callId = replay.kind === "inflight" ? replay.callId : event.toolCall.toolCallId;
          const originalOccurrence = toolOccurrenceIdFor(priorEvents as readonly DurableHarnessEvent[], callId);
          const occurrenceId = replay.kind === "none" ? toolOccurrenceId(event) : originalOccurrence ?? toolOccurrenceId(event);
          // Keep event occurrence behavior unchanged. A legacy unfinished replay's replacement
          // occurrence is not safe to expose as the original write's deduplication identity.
          const invocationId = replay.kind === "none" ? occurrenceId : originalOccurrence;
          toolReplayStates.set(event.toolCall.toolCallId, { replay, callId, occurrenceId, invocationId });
          if (replay.kind !== "none" || protectedCode || recorder?.hasEvents(currentModelStepNumber ?? -1)) {
            return;
          }
          const eventData = await toolCallEventData(
            { ...event, caller: "model", mcp: mcpToolMetadata(turnTools, event.toolCall.toolName, event.toolCall.input) },
            prepared!.files,
            traceOptions,
          );
          return emitTurnEvent({
            type: "harness.tool_call.started",
            eventId: agentToolStartId(session.id, occurrenceId),
            stepId: stepIdFor(stepNumber),
            occurrenceId,
            payload: eventData.payload,
            metadata: eventData.metadata,
          });
          }),
          onToolExecutionEnd: (toolEnd) => records.record(async () => {
            const event = harnessToolExecutionEnd(toolEnd, currentModelStepNumber);
            // A call refused before it ran has no outcome to record. One that did run is
            // recorded even after another record failed, so a rerun does not repeat it.
            if (protectedCode || !records.ran(event.toolCall.toolCallId) || recorder?.hasEvents(currentModelStepNumber ?? -1)) {
              return;
            }
            const state = toolReplayStates.get(event.toolCall.toolCallId);
            if (state?.replay.kind === "completed" || state?.replay.kind === "failed") {
              // The restart can have come between a call's saved outcome and the event about it.
              if (!state.journaled || hasPriorEvent(state.occurrenceId, "harness.tool_call.succeeded", "harness.tool_call.failed")) return;
            }
            const occurrenceId = state?.occurrenceId ?? toolOccurrenceId(event);
            const toolEvent = state?.replay.kind === "inflight" && state.callId !== undefined
              ? toolEventWithCallId(event, state.callId)
              : event;
            const eventData = await toolCallEventData(
              {
              ...toolEvent, caller: "model",
              mcp: mcpToolMetadata(turnTools, toolEvent.toolCall.toolName, toolEvent.toolCall.input),
              gate: turnToolGate?.trace(event.toolCall.toolCallId) ?? triggers.trace(event.toolCall.toolName),
            },
              prepared!.files,
              traceOptions,
            );
            return emitTurnEvent({
              type: event.success ? "harness.tool_call.succeeded" : "harness.tool_call.failed",
              occurrenceId,
              payload: eventData.payload,
              metadata: eventData.metadata,
            });
          }),
        });
      } catch (error) {
        if (records.failure !== undefined) throw records.failure.error;
        throw limits.exceeded() ?? error;
      }
      stepControls?.close();
      await settleRequiredRecords(records, result.steps.length - 1, emitTurnEvent);
      // A step or cost limit stopped the model while it still wanted to call tools.
      const limited = limits.exceeded();
      if (limited !== undefined) throw limited;
      if (!protectedCode) warnings.push(...providerWarnings(result.warnings));
      const found = parkedResultFromSteps(result.steps);
      // Tools that waited in `ask` park the turn on their step's one continuation.
      const waiting = found === undefined || orchestration === undefined
        ? undefined
        : await waitingPark({ services: orchestration, sessionId: session.id, turnId, steps: result.steps });
      const parked = found === undefined || waiting === undefined
        ? found
        : { ...found, continuationId: waiting.continuationId, pending: waiting.pending };
      if (parked !== undefined && orchestration !== undefined) {
        const waitingCalls = waiting?.record.waits.filter(wait => wait.rerun).map(wait => wait.parkedToolCallId) ?? [];
        await saveParkedTurn({
          services: orchestration,
          session,
          continuationId: parked.continuationId,
          system: snapshot?.registry.hasAttachedMemory ? parkedSystem : built.system,
          // Every step's messages: `response.messages` holds only the last step's.
          messages: inbox.withArrived([...built.messages, ...result.responseMessages]),
          type: resumed?.type ?? options.type,
          pin: options.turnPin,
          snapshotReceipts: snapshot?.capabilities?.receipts(),
          metadata: options.turnMetadata,
          agentPins: [...(agentTurn?.pins(waitingCalls) ?? []), ...(recorder?.savedPins(stepIdFor(result.steps.length - 1), waitingCalls) ?? [])],
          ...(budget === undefined ? {} : { budgetRef: budget.ref }),
        });
        if (waiting !== undefined) await recordWaitingPark(waiting, orchestration);
      }
      if (parkedId !== undefined) {
        await closeParkedTurn(requireOrchestration(orchestration), parkedId);
      }

      // The model can continue after check-in. Keep the workspace alive through the
      // final writes before taking the turn's persistence snapshot and disposing it.
      await shellTasks?.drain();
      const persistence = await commitTerminalPersistence();
      await reportTerminalPersistence(persistence);
      const reply = protectedCode === undefined || parked !== undefined
        ? undefined : await protectedCode.beforeReply(result.text || undefined);

      // The sandbox is disposed before the turn closes, so its usage event (what the turn
      // ran on and what that cost) lands inside the turn's trace.
      await disposeTurnRuntime(turnRuntime, emitTurnEvent);
      turnRuntime = undefined;
      const parsedResult = parked === undefined && shapeContext !== undefined && !protectedCode && outputSpec !== undefined
        ? { output: result.output as TOutput } : undefined;
      await emitSessionCompleted(parsedResult === undefined ? undefined : parsed(parsedResult.output, result.text));
      await setIdle();

      if (parked !== undefined) {
        return {
          ...parked,
          session,
          artifacts: await listArtifacts(),
          trace: prepared.trace,
          warnings,
        };
      }

      const artifacts = await listArtifacts();
      await reply?.confirmDelivery();
      const text = reply?.text ?? result.text;
      const output = parsedResult !== undefined ? parsedResult.output
        : outputSpec === undefined ? (text as TOutput) : (result.output as TOutput);
      const snapshotSettingsStepLimit = settingsStop?.reached();
      const snapshotToolCallLimit = toolBudgetStop?.exhausted();
      const stopReason = closing.reason() ?? softStopReason;
      return {
        status: "completed",
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(snapshotSettingsStepLimit === undefined ? {} : { snapshotSettingsStepLimit }),
        ...(snapshotToolCallLimit === undefined ? {} : { snapshotToolCallLimit }),
        text,
        output,
        ...(reply?.declaredOutput === undefined ? {} : { declaredOutput: reply.declaredOutput }),
        session,
        artifacts,
        trace: prepared.trace,
        persistence,
        commitManual: createManualCommit(prepared, session, emitTurnEvent, options),
        warnings,
      };
    } catch (caught) {
      stepControls?.close();
      if (contextOnly) {
        turnFailed = true;
        throw caught;
      }
      const cause = turnLimitCause(caught);
      const error = protectedCode && !(cause instanceof HarnessCodeHookError || cause instanceof HarnessTurnLimitError)
        ? new HarnessCodeHookError({ surface: "beforeReply", path: "fail_closed", reason: "execution_failed" })
        : attachmentRead && !(cause instanceof HarnessTurnLimitError)
          ? new Error("The attachment model request failed.")
          : cause;
      turnFailed = true;
      await shellTasks?.drain({ cancel: true }).catch(() => {});
      // The sandbox first, for the same reason as on the success path: its usage event has to
      // precede the terminal session event. Disposal never throws.
      await disposeTurnRuntime(turnRuntime, emitTurnEventForDispose);
      turnRuntime = undefined;
      // Failure bookkeeping must never mask the root error: with a remote durability sink,
      // the sink itself may be what failed, and these emits would fail the same way.
      try {
        await setSessionState(session, "failed");
      } catch {
        // Preserve the original turn failure.
      }
      if (prepared) {
        const traceOptions = resolveTraceOptions(options.harness.config.trace, options.trace);
        try {
          if (lastStartedModelStep && !protectedCode) {
            await emitHarnessEvent(
              prepared,
              session,
              {
                type: "harness.model.failed",
                occurrenceId: lastStartedModelStep.occurrenceId,
                turnId,
                stepId: stepIdFor(lastStartedModelStep.stepNumber - 1),
                ...modelFailedEventData({
                  callId: lastStartedModelStep.callId,
                  stepNumber: lastStartedModelStep.stepNumber,
                  model: lastStartedModelStep.model,
                  durationMs: Date.now() - lastStartedModelStep.startedAt,
                  reasoning: reasoning.failed(lastStartedModelStep.stepNumber - 1),
                  error,
                }),
              },
              traceOptions,
              nextCallbackSequence,
              options,
              { runId, durability, onTraceError },
            );
          }
          await emitHarnessEvent(
            prepared,
            session,
            {
              type: "harness.session.failed",
              turnId,
              payload: {
                sessionId: session.id,
                turnId,
                error: error instanceof Error ? error.message : String(error),
                ...(error instanceof HarnessTurnLimitError ? { reason: error.reason } : {}),
              },
              metadata: {
                error: error instanceof Error ? error.message : String(error),
                ...(error instanceof HarnessTurnLimitError ? { reason: error.reason } : {}),
              },
            },
            traceOptions,
            nextCallbackSequence,
            options,
            { runId, durability, onTraceError },
          );
        } catch {
          // Preserve the original turn failure.
        }
      }
      throw error;
    } finally {
      await recording?.end();
      stopParamsRefresh?.();
      snapshot?.capabilities?.releaseAttachedMemory();
      limits.dispose();
      // Dispose the environment first: closing MCP can throw on the success path, and the
      // sandbox child process must be reaped regardless. Normally it is already gone (both
      // paths above dispose before their terminal event); this covers a turn that parked.
      await disposeTurnRuntime(turnRuntime, emitTurnEventForDispose);
      await disposePreparedTurn(prepared, emitTurnEventForDispose);
      if (readOnlyDirs) session.setReadOnlyPersistentDirs(readOnlyDirs);
      await closeResolvedMcpGateway(resolvedMcp, { suppressErrors: turnFailed });
    }

    /** Whether the run this one continues recorded such an event already. */
    function hasPriorEvent(occurrenceId: string, ...types: readonly string[]): boolean {
      return saved !== undefined && priorEvents.some(event => event.occurrenceId === occurrenceId && types.includes(event.type));
    }

    function toolOccurrenceId(event: { toolCall: { toolCallId: string } }): string {
      const existing = toolOccurrences.get(event.toolCall.toolCallId);
      if (existing !== undefined) {
        return existing;
      }
      const occurrenceId = createEventId();
      toolOccurrences.set(event.toolCall.toolCallId, occurrenceId);
      return occurrenceId;
    }
  };
  return typeof mode === "object" ? run() : baseConfig.host.runExclusive(session, { turnId }, run);
}

async function closeResolvedMcpGateway(
  resolvedMcp: ResolvedHarnessMcpGateway | undefined,
  options: { suppressErrors: boolean },
): Promise<void> {
  if (resolvedMcp === undefined) {
    return;
  }
  if (!options.suppressErrors) {
    try {
      await resolvedMcp.close();
    } catch (cause) {
      throw new HarnessTerminalStageError("mcp_close", { cause });
    }
    return;
  }
  try {
    await resolvedMcp.close();
  } catch {
    // Preserve the original turn failure.
  }
}

/**
 * What an earlier run recorded for this call: its own record first (by `toolCallId`), else the
 * latest matching one no other call of this run has taken. Marks the record taken.
 */
function toolReplayForEvent(
  events: readonly DurableHarnessEvent[],
  event: { stepNumber?: number | undefined; toolCall: { toolCallId: string; toolName: string; input?: unknown } },
  claimed: Set<string>,
): ToolReplay {
  if (!("input" in event.toolCall)) {
    return { kind: "none" };
  }
  const replay = findToolReplay(events, {
    caller: "model",
    toolName: event.toolCall.toolName,
    args: event.toolCall.input,
    ...(event.stepNumber === undefined ? {} : { turn: event.stepNumber + 1 }),
  }, { callId: event.toolCall.toolCallId, claimed });
  if (replay.kind !== "none" && replay.callId !== undefined) claimed.add(replay.callId);
  return replay;
}

function toolOccurrenceIdFor(
  events: readonly DurableHarnessEvent[],
  callId: string | undefined,
): string | undefined {
  if (callId === undefined) {
    return undefined;
  }
  return events.find((event) =>
    event.type === "harness.tool_call.started" &&
    isObject(event.payload) &&
    event.payload.callId === callId
  )?.occurrenceId;
}

function toolEventWithCallId<TEvent extends { toolCall: { toolCallId: string } }>(
  event: TEvent,
  callId: string,
): TEvent {
  return {
    ...event,
    toolCall: {
      ...event.toolCall,
      toolCallId: callId,
    },
  };
}

function replayedSimpleModelOutput<TOutput>(
  replay: ModelReplay<unknown>,
  outputSpec: Output.Output<TOutput> | undefined,
): { text: string; output: TOutput } | undefined {
  if (replay.kind !== "completed" || !isObject(replay.response)) {
    return undefined;
  }
  if (Array.isArray(replay.response.toolCalls) && replay.response.toolCalls.length > 0) {
    return undefined;
  }
  if (typeof replay.response.text !== "string") {
    return undefined;
  }
  if (outputSpec === undefined) {
    return { text: replay.response.text, output: replay.response.text as TOutput };
  }
  if (!("output" in replay.response)) {
    return undefined;
  }
  return { text: replay.response.text, output: replay.response.output as TOutput };
}

function modelOccurrenceIdFor(
  events: readonly DurableHarnessEvent[],
  callId: string,
): string | undefined {
  return events.find((event) =>
    event.type === "harness.model.called" &&
    isObject(event.payload) &&
    event.payload.callId === callId
  )?.occurrenceId;
}

function stageOptions<TInput, TExtraBody, TOutput>(
  messages: UIMessage[],
  session: HarnessSession,
  files: PreparedTurn<TExtraBody>["files"],
  emit: (event: PreparedTurnEvent) => Promise<void>,
  config: Harness<any, TExtraBody>["config"],
  options: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
): StageChatMessagesOptions<TExtraBody> {
  const out: StageChatMessagesOptions<TExtraBody> = {
    messages,
    session,
    files,
    emit,
    traceOptions: resolveTraceOptions(config.trace, options.trace),
  };
  if (config.chat !== undefined) {
    out.chat = config.chat;
  }
  if (options.extraBody !== undefined) {
    out.extraBody = options.extraBody;
  }
  if (options.abortSignal !== undefined) {
    out.abortSignal = options.abortSignal;
  }
  if (options.restage !== undefined) {
    out.restage = options.restage;
  }
  return out;
}

function messageInputOptions<TInput, TExtraBody, TOutput>(
  options: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
): Pick<
  BuildModelMessagesOptions<TExtraBody>,
  "messages" | "type" | "input" | "extraBody"
> {
  const out: Pick<
    BuildModelMessagesOptions<TExtraBody>,
    "messages" | "type" | "input" | "extraBody"
  > = {};
  if (options.messages !== undefined) {
    out.messages = options.messages;
  }
  if (options.type !== undefined) {
    out.type = options.type;
  }
  if (options.input !== undefined) {
    out.input = options.input;
  }
  if (options.extraBody !== undefined) {
    out.extraBody = options.extraBody;
  }
  return out;
}

function runtimeOptions<TInput, TExtraBody, TOutput>(
  config: Harness<any, TExtraBody>["config"],
  options: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
  tools: ToolSet,
): Parameters<PreparedTurn<TExtraBody>["createSandbox"]>[0] {
  const out: Parameters<PreparedTurn<TExtraBody>["createSandbox"]>[0] = {
    tools,
  };
  const runtime = resolveRuntimeOptions(config.runtime, options.runtime);
  if (runtime !== undefined) {
    out.runtime = runtime;
  }
  if (options.extraBody !== undefined) {
    out.extraBody = options.extraBody;
  }
  if (options.abortSignal !== undefined) {
    out.abortSignal = options.abortSignal;
  }
  return out;
}

/** A turn's config: the harness's, with the call's options applied and a model chosen. */
type TurnConfig<TExtraBody> = Harness<any, TExtraBody>["config"] & { model: NonNullable<Harness<any, TExtraBody>["config"]["model"]> };

function resolveTurnConfig<TInput, TExtraBody, TOutput>(
  config: Harness<any, TExtraBody>["config"],
  options: GenerateHarnessOptions<TInput, TExtraBody, TOutput>,
): TurnConfig<TExtraBody> {
  const model = options.model ?? config.model;
  if (model === undefined) {
    throw new HarnessInputError(
      "Little Harness model is required. Provide model to createHarness(...) or to this harness call.",
      { option: "model" },
    );
  }

  const out: TurnConfig<TExtraBody> = {
    ...config,
    model,
  };
  if (options.system !== undefined) {
    out.system = options.system;
  }
  if (options.maxOutputTokens !== undefined) out.maxOutputTokens = options.maxOutputTokens;
  if (options.contextSummaryModel !== undefined) out.contextSummaryModel = options.contextSummaryModel;
  const runtime = resolveRuntimeOptions(config.runtime, options.runtime);
  if (runtime !== undefined) {
    out.runtime = runtime;
  }
  return snapshotConfig(out, options);
}

function resolveRuntimeOptions(
  configRuntime: HarnessRuntimeOptions | undefined,
  optionsRuntime: HarnessRuntimeOptions | undefined,
): HarnessRuntimeOptions | undefined {
  if (configRuntime === undefined) {
    return optionsRuntime;
  }
  if (optionsRuntime === undefined) {
    return configRuntime;
  }
  return { ...configRuntime, ...optionsRuntime };
}

function toolsForModel(
  tools: ToolSet,
  runtime: HarnessSandbox,
  runtimeOptions: HarnessRuntimeOptions | undefined,
  shellTasks: ShellTaskScope | undefined,
): ToolSet {
  if (runtimeOptions?.bash === false) {
    return { ...tools };
  }
  return { ...tools, bash: runtime.shellTool(shellTasks) };
}

function stopWhenWithPark(
  stopWhen: Parameters<typeof generateText>[0]["stopWhen"],
  limit: StopCondition<any> | undefined,
  onSoftStop: ((reason: "step-limit" | "stop-condition") => void) | undefined,
  maxModelSteps: number | undefined,
  connect: (event: { steps: readonly unknown[] }) => boolean,
): Parameters<typeof generateText>[0]["stopWhen"] {
  return [modelStepBudget(maxModelSteps, stopWhen, onSoftStop), ...(limit === undefined ? [] : [limit]), parkedThisStep, connect];
}

/** The model's id, for a `price` function. */
function modelName(model: unknown): string {
  if (typeof model === "string") return model;
  if (typeof model === "object" && model !== null && typeof (model as { modelId?: unknown }).modelId === "string") {
    return (model as { modelId: string }).modelId;
  }
  return "unknown";
}

function runtimeSystem(
  system: string,
  runtime: Pick<HarnessSandbox, "systemHints">,
  activeTools: readonly string[] | undefined,
): string {
  return systemWithRuntimeHints(system, runtime.systemHints({ activeTools })) as string;
}

function runtimeAwarePrepareStep(
  prepareStep: Parameters<typeof generateText>[0]["prepareStep"],
  baseSystem: string,
  runtime: Pick<HarnessSandbox, "systemHints">,
  activeTools: readonly string[] | undefined,
  snapshot = false,
): Parameters<typeof generateText>[0]["prepareStep"] {
  if (snapshot || prepareStep === undefined) {
    return prepareStep;
  }

  return (async (event: Parameters<NonNullable<Parameters<typeof generateText>[0]["prepareStep"]>>[0]) => {
    const result = await prepareStep(event as never);
    const resultRecord = isObject(result) ? result : {};
    return {
      ...resultRecord,
      system: systemWithRuntimeHints(
        resultRecord.system !== undefined ? resultRecord.system : baseSystem,
        runtime.systemHints({
          activeTools: prepareStepActiveTools(resultRecord, activeTools),
        }),
      ),
    };
  }) as Parameters<typeof generateText>[0]["prepareStep"];
}

function guardedModelPrepareStep(
  prepareStep: Parameters<typeof generateText>[0]["prepareStep"],
  records: Pick<RequiredRecords<unknown>, "throwIfFailed">,
): NonNullable<Parameters<typeof generateText>[0]["prepareStep"]> {
  return async (event) => {
    records.throwIfFailed();
    if (prepareStep === undefined) return undefined;
    return await prepareStep(event as never);
  };
}

function prepareStepActiveTools(
  prepareStepResult: Record<string, unknown>,
  fallback: readonly string[] | undefined,
): readonly string[] | undefined {
  if (prepareStepResult.activeTools === undefined) {
    return fallback;
  }
  return Array.isArray(prepareStepResult.activeTools)
    ? prepareStepResult.activeTools.filter((toolName): toolName is string => typeof toolName === "string")
    : undefined;
}

function systemWithRuntimeHints(system: unknown, hints: readonly string[]): unknown {
  if (hints.length === 0) {
    return system;
  }
  if (typeof system === "string") {
    return [system, ...hints].filter(Boolean).join("\n\n");
  }
  const hintMessages = hints.map((content) => ({ role: "system" as const, content }));
  if (Array.isArray(system)) {
    return [...system, ...hintMessages];
  }
  if (isObject(system) && system.role === "system") {
    return [system, ...hintMessages];
  }
  return [stableStringify(system), ...hints].filter(Boolean).join("\n\n");
}

async function getOrCreateSession<TExtraBody>(
  harness: Harness<any, TExtraBody>,
  id: string | undefined,
  extraBody: TExtraBody | undefined,
): Promise<HarnessSession> {
  const request: { id?: string; extraBody?: TExtraBody } = {};
  if (id !== undefined) {
    request.id = id;
  }
  if (extraBody !== undefined) {
    request.extraBody = extraBody;
  }
  return harness.sessions.getOrCreate(request);
}

async function callGenerateText(options: {
  promptCaching: boolean;
  model: Parameters<typeof generateText>[0]["model"];
  system: string;
  messages: Parameters<typeof generateText>[0]["messages"];
  downloadFile?: Parameters<typeof generateText>[0]["experimental_download"];
  tools: ToolSet;
  output?: Output.Output<unknown> | undefined;
  temperature?: Parameters<typeof generateText>[0]["temperature"];
  maxOutputTokens?: Parameters<typeof generateText>[0]["maxOutputTokens"] | undefined;
  abortSignal?: AbortSignal | undefined;
  stopWhen?: Parameters<typeof generateText>[0]["stopWhen"];
  prepareStep?: Parameters<typeof generateText>[0]["prepareStep"];
  toolChoice?: Parameters<typeof generateText>[0]["toolChoice"];
  activeTools?: Parameters<typeof generateText>[0]["activeTools"];
  providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
  headers?: Parameters<typeof generateText>[0]["headers"];
  maxRetries?: Parameters<typeof generateText>[0]["maxRetries"];
  onToolExecutionStart?: Parameters<typeof generateText>[0]["onToolExecutionStart"];
  onToolExecutionEnd?: Parameters<typeof generateText>[0]["onToolExecutionEnd"];
  onStepStart?: Parameters<typeof generateText>[0]["onStepStart"];
  onStepEnd?: Parameters<typeof generateText>[0]["onStepEnd"];
}) {
  const request: Record<string, unknown> = {
    model: options.model,
    instructions: options.system,
    messages: options.messages,
    tools: options.tools,
  };
  if (options.output !== undefined) {
    request.output = options.output;
  }
  if (options.maxOutputTokens !== undefined) {
    request.maxOutputTokens = options.maxOutputTokens;
  }
  if (options.temperature !== undefined) {
    request.temperature = options.temperature;
  }
  if (options.abortSignal !== undefined) {
    request.abortSignal = options.abortSignal;
  }
  if (options.stopWhen !== undefined) {
    request.stopWhen = options.stopWhen;
  }
  if (options.prepareStep !== undefined) {
    request.prepareStep = options.prepareStep;
  }
  if (options.toolChoice !== undefined) {
    request.toolChoice = options.toolChoice;
  }
  if (options.activeTools !== undefined) {
    request.activeTools = options.activeTools;
  }
  if (options.providerOptions !== undefined) {
    request.providerOptions = options.providerOptions;
  }
  if (options.headers !== undefined) {
    request.headers = options.headers;
  }
  if (options.maxRetries !== undefined) {
    request.maxRetries = options.maxRetries;
  }
  if (options.onStepStart !== undefined) {
    request.onStepStart = options.onStepStart;
  }
  if (options.onStepEnd !== undefined) {
    request.onStepEnd = options.onStepEnd;
  }
  if (options.onToolExecutionStart !== undefined) {
    request.onToolExecutionStart = options.onToolExecutionStart;
  }
  if (options.onToolExecutionEnd !== undefined) {
    request.onToolExecutionEnd = options.onToolExecutionEnd;
  }
  if (options.promptCaching) {
    withPromptCaching(request);
  }
  if (options.downloadFile !== undefined) {
    request.experimental_download = options.downloadFile;
  }
  return generateText(request as Parameters<typeof generateText>[0]);
}

async function emitHarnessEvent<TExtraBody>(
  prepared: PreparedTurn<TExtraBody>,
  session: HarnessSession,
  event: PreparedTurnEvent,
  traceOptions: ResolvedHarnessTraceOptions,
  nextSequence: () => number,
  options: {
    harness: Harness<any, TExtraBody>;
    onEvent?: HarnessEventHandler;
  },
  occurrence: {
    runId: string;
    durability?: HarnessSessionLog | undefined;
    onTraceError?: ((error: unknown, event: TraceHarnessEventInput) => Promise<void> | void) | undefined;
  },
  context?: HarnessEventContext,
): Promise<void> {
  const sanitizedEvent = sanitizeHarnessEvent(event, traceOptions);
  const { payload, ...traceEvent } = sanitizedEvent;
  const appendIdempotencyKey = createHarnessAppendIdempotencyKey({
    runId: occurrence.runId,
    eventType: traceEvent.type,
    logicalEventId:
      traceEvent.occurrenceId ??
      stableHash({
        turnId: traceEvent.turnId,
        stepId: traceEvent.stepId,
        parentEventId: traceEvent.parentEventId,
        type: traceEvent.type,
        payload,
        metadata: traceEvent.metadata,
      }),
  });
  await emitHarnessOccurrence({
    type: traceEvent.type,
    runId: occurrence.runId,
    appendIdempotencyKey,
    ...(traceEvent.occurrenceId === undefined ? {} : { occurrenceId: traceEvent.occurrenceId }),
    ...(payload === undefined ? {} : { payload }),
    ...(traceEvent.metadata === undefined ? {} : { metadata: traceEvent.metadata }),
    ...(occurrence.durability === undefined ? {} : { durability: occurrence.durability }),
    trace: {
      append: async () => {
        const fullEvent: HarnessEvent = traceOptions.enabled
          ? await prepared.emit(traceEvent)
          : validateTraceEvent({
              ...traceEvent,
              schemaVersion: "lh.trace.v2",
              eventId: traceEvent.eventId ?? createEventId(),
              sequence: nextSequence(),
              sessionId: session.id,
              timestamp: new Date().toISOString(),
              metadata: traceEvent.metadata ?? {},
            }) as HarnessEvent;
        if (context === undefined) {
          await options.harness.config.onEvent?.(fullEvent);
          await options.onEvent?.(fullEvent);
        } else {
          await options.harness.config.onEvent?.(fullEvent, context);
          await options.onEvent?.(fullEvent, context);
        }
      },
    },
    ...(event.type === "harness.sub_agent.completed"
      ? { onTraceError: async (error: unknown, input: TraceHarnessEventInput) => {
        await occurrence.onTraceError?.(error, input);
        throw error;
      } }
      : occurrence.onTraceError === undefined ? {} : { onTraceError: occurrence.onTraceError }),
  });
}

function sanitizeHarnessEvent(
  event: PreparedTurnEvent,
  traceOptions: ResolvedHarnessTraceOptions,
): PreparedTurnEvent {
  if (event.metadata === undefined) {
    return event;
  }
  return {
    ...event,
    metadata: sanitizeTraceValue(event.metadata, traceOptions)
      .value as NonNullable<PreparedTurnEvent["metadata"]>,
  };
}

function withTurnId(event: PreparedTurnEvent, turnId: string): PreparedTurnEvent {
  return event.turnId ? event : { ...event, turnId };
}

function stepIdFor(zeroBasedStepNumber: number): string {
  return `step_${zeroBasedStepNumber + 1}`;
}

function eventStepNumber(event: unknown): number {
  if (isObject(event) && Number.isInteger(event.stepNumber)) {
    return event.stepNumber as number;
  }
  return 0;
}

function eventModel(event: unknown, fallback: Parameters<typeof generateText>[0]["model"]): EventModel {
  if (isObject(event) && isObject(event.model)) {
    return event.model as { provider?: string; modelId?: string };
  }
  // AI SDK 7 step-start events flatten the model into top-level provider/modelId.
  if (isObject(event) && typeof event.provider === "string" && typeof event.modelId === "string") {
    return { provider: event.provider, modelId: event.modelId };
  }
  return fallback;
}

function modelMetadata(model: EventModel): { provider?: string; modelId?: string } {
  const value = model as { provider?: unknown; modelId?: unknown };
  const out: { provider?: string; modelId?: string } = {};
  if (typeof value.provider === "string") {
    out.provider = value.provider;
  }
  if (typeof value.modelId === "string") {
    out.modelId = value.modelId;
  }
  return out;
}

function eventSystem(event: unknown, fallback: string): string {
  // AI SDK 7 renamed the step's system prompt to `instructions`; `system` is the v6 name.
  const value = uncachedInstructions(isObject(event) ? event.instructions ?? event.system : undefined);
  if (value === undefined) {
    return fallback;
  }
  return typeof value === "string" ? value : stableStringify(value);
}

function eventMessages(
  event: unknown,
  fallback: ModelMessage[],
): ModelMessage[] {
  return isObject(event) && Array.isArray(event.messages)
    ? (event.messages as ModelMessage[])
    : fallback;
}

function eventTools(event: unknown, fallback: ToolSet): ToolSet {
  return isObject(event) && isObject(event.tools) ? (event.tools as ToolSet) : fallback;
}

function eventText(event: unknown): string {
  return isObject(event) && typeof event.text === "string" ? event.text : "";
}

function isFinalModelResponse(event: unknown): boolean {
  if (!isObject(event)) return false;
  return event.finishReason === "stop" &&
    (!Array.isArray(event.toolCalls) || event.toolCalls.length === 0);
}

function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function createManualCommit<TExtraBody>(
  prepared: PreparedTurn<TExtraBody>,
  session: HarnessSession,
  emit: (event: PreparedTurnEvent) => Promise<void>,
  options: {
    harness: Harness<any, TExtraBody>;
    onPersistenceError?: (error: PersistenceError) => void | Promise<void>;
  },
): HarnessCompletedResult["commitManual"] {
  let commit: ReturnType<HarnessCompletedResult["commitManual"]> | undefined;
  return () => {
    commit ??= options.harness.config.host
      .runExclusive(session, { turnId: createTurnId() }, () =>
        prepared.commitPersistentDirs({ mode: "manual", emit }),
      )
      .then(async (status) => {
        if (status.status === "failed") {
          const error: PersistenceError = { session, failedCommits: status.failedCommits };
          await options.harness.config.onPersistenceError?.(error);
          await options.onPersistenceError?.(error);
        }
        return status;
      });
    return commit;
  };
}

function providerWarnings(warnings: unknown[] | undefined): HarnessWarning[] {
  return (warnings ?? []).map((warning) => ({
    code: "provider_warning",
    message: providerWarningMessage(warning),
    metadata: { warning: warning as Record<string, unknown> },
  }));
}

function providerWarningMessage(warning: unknown): string {
  if (warning && typeof warning === "object") {
    if ("message" in warning && typeof warning.message === "string") {
      return warning.message;
    }
    if ("feature" in warning && typeof warning.feature === "string") {
      return `Provider warning for ${warning.feature}`;
    }
  }
  return "Provider warning";
}

async function setSessionState(
  session: HarnessSession,
  state: "idle" | "running" | "failed",
): Promise<void> {
  // Optional call: sessions written against the pre-port contract may not implement the
  // typed mutators yet; state tracking degrades gracefully instead of failing every turn.
  await session.setStatus?.({ state });
}
