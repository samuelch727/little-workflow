import { parsedOutputContext, turnShapeContext } from "./turn-shape.js";
import { attachmentDownload } from "../runtime/attachments.js";
import { agentToolStartId, createAgentTurn } from "../sub-agents/turn.js";
import type { CodeFlowTurn, CodeFlowValue } from "../code-flow/types.js";
import { assertCodeFlowTurnSupported, codeFlowTurnPersistence, runTurnCodeFlow } from "../code-flow/turn.js";
import { HarnessCodeHookError } from "../reviewer-code-hooks.js";
import { codeHookUiStream, latestCodeHookUserText } from "./code-hook-delivery.js";
import { contextInputRequest, recordContextInputUsage } from "../context-policy/calibration.js";
import { contextOverflowRecovery } from "../context-policy/overflow.js";
import { contextLanguageModel, contextPreparationRebuilder, contextPrepareStep, resolveContextRuntime } from "../context-policy/prepare.js";
import { listTerminalArtifacts } from "./artifact-list-outcome.js";
import { appendStopCondition, modelStepBudget, snapshotSettingsStepStop, STEP_LIMIT_CLOSING_NOTE } from "./model-step-budget.js";
import { turnStepControls } from "./turn-step-controls.js";
import { snapshotToolBudgetStop, turnToolBudget, turnToolCalls } from "./tool-budget.js";
import { randomUUID } from "node:crypto";
import {
  createUIMessageStreamResponse,
  type StopCondition,
  type TextStreamPart,
  streamText,
  toUIMessageStream,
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
import {
  applyConnectorToolPolicy,
  resolveConnectorTools,
  type ConnectorToolPolicy,
} from "../connectors/tool-extensions.js";
import type { HarnessSessionLog, TraceHarnessEventInput } from "../events/occurrence.js";
import {
  createHarnessAppendIdempotencyKey,
  emitHarnessOccurrence,
} from "../events/occurrence.js";
import { HarnessInputError, HarnessTerminalStageError } from "../errors.js";
import { createEventId, createTurnId, useTurnId } from "../ids.js";
import type { ResolvedHarnessMcpGateway } from "../mcp.js";
import { mcpConnectThisStep, mcpToolMetadata } from "../mcp-tool-metadata.js";
import { buildModelMessages, type BuildModelMessagesOptions } from "../runtime/messages.js";
import { wrapToolsWithHarnessContext } from "../runtime/tools.js";
import { resolveTraceOptions } from "../trace/options.js";
import { sanitizeTraceValue } from "../trace/redaction.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import { validateTraceEvent } from "../trace/validate.js";
import type {
  Harness,
  HarnessActiveConnector,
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
  PreparedTurn,
} from "../types.js";
import { abstractToolHiddenWarning, partitionExecutableTools } from "./abstract-tools.js";
import { stableHash } from "../utils/canonical-hash.js";
import type { ShellTaskScope } from "../runtime/shell-tasks.js";
import { assembleTurnTools, disposePreparedTurn, disposeTurnRuntime, prepareTurnTriggers, turnToolOrigins } from "./turn-tools.js";
import { createTurnToolGate } from "../tool-gate.js";
import { harnessToolExecutionEnd, harnessToolExecutionStart } from "./tool-execution-events.js";
import { createArtifactAccessor, createEventedFileWriter } from "./evented-file-writer.js";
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
import type { HarnessParkedResult, StreamHarnessCompletedResult, StreamHarnessTurnFinished } from "./result.js";
import { parkedResultFromSteps, parkedThisStep } from "./park-resume.js";
import { recordWaitingPark, RERUN_STEP_ID, waitingPark } from "./waiting-tools.js";
import { requiredRecords, settleRequiredRecords, type RequiredRecords } from "./required-records.js";
import { closeParkedTurn, requireOrchestration, resumedModelMessages, resumedWithToolFiles, saveParkedTurn } from "./parked-turns.js";
import { interruptedModelEvent, savedTurnDecision, turnContinuedEvent, turnRecording, withSavedTurn } from "./continue-turn.js";
import { savedAsParkedTurn, type SavedTurn, type TurnRecorder } from "./turn-journal.js";
import { stageChatMessages, type StageChatMessagesOptions } from "./stage-message.js";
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

class AttachmentTurnToolError extends Error {}

export type StreamHarnessOptions<TInput = unknown, TExtraBody = unknown, TOutput = unknown> =
  HarnessAgentOptions & {
    harness: Harness<any, TExtraBody>;
    /** One user message, as plain text. Use this or `messages`, not both. */
    prompt?: string;
    messages?: UIMessage[];
    /** A host-owned file resolver used only for the turn's model requests. */
    downloadFile?: Parameters<typeof streamText>[0]["experimental_download"];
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
    /** An unused ID from createTurnId(), when a trusted host must bind a capability before starting the turn. */
    reservedTurnId?: string;
    /** How this turn started (a message, a schedule, an API call), for trace readers such as LittleDB. */
    trigger?: HarnessTrigger;
    /** Host-owned trigger check record. Start metadata includes only its summary. */
    triggerRun?: import("../triggers/contract.js").TriggerRunRecord;
    connector?: HarnessActiveConnector;
    connectorTools?: ToolSet;
    toolPolicy?: ConnectorToolPolicy;
    /** The session log (durable event log) this run appends to and replays from. */
    sessionLog?: HarnessSessionLog;
    /**
     * Goes on with this turn of the `session`, which a restart cut off, from its last finished step.
     * It keeps its id, messages, trace and budget, so leave out `prompt`, `type` and `input`. The
     * stream has the same message id and starts with the finished steps again. `unfinishedTurns`
     * lists such turns.
     */
    continueTurn?: string;
    onTraceError?: (error: unknown, event: TraceHarnessEventInput) => Promise<void> | void;
    onEvent?: HarnessEventHandler;
    onPersistenceError?: (error: PersistenceError) => void | Promise<void>;
    /** Messages that arrive while the turn runs, read before each model step. See {@link HarnessInbox}. */
    inbox?: HarnessInbox;
    /** Called once the turn's id and its `turnOptions` metadata are known, before it runs. */
    onTurnStart?: (turn: HarnessTurnStart) => void | Promise<void>;
    uiMessageStream?: {
      onError?: (error: unknown) => string;
      /** The reply message's id in the UI message stream. Default: `msg_` and a random UUID. */
      generateMessageId?: () => string;
      /** Include reasoning parts in the UI message stream. Defaults to the AI SDK's behavior. */
      sendReasoning?: boolean;
    };
  };

export type StreamHarnessResult<TOutput = string> = {
  text: PromiseLike<string>;
  output: PromiseLike<TOutput>;
  /** Incremental assistant text, like AI SDK `streamText`'s `.textStream` — for non-AI-SDK consumers. */
  readonly textStream: AsyncIterable<string>;
  toUIMessageStream(): ReadableStream;
  toUIMessageStreamResponse(options?: ResponseInit): Response;
  finished: Promise<StreamHarnessTurnFinished>;
};

type PreparedTurnEvent = Omit<HarnessEvent, "timestamp" | "sessionId"> & { payload?: JsonObject };
type EventModel = Parameters<typeof streamText>[0]["model"] | { provider?: string; modelId?: string };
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

type StartedStream<TOutput> = {
  clientStream: ReadableStream;
  text: Promise<string>;
  output: Promise<TOutput>;
};

/**
 * Decode a harness UI-message stream into a plain incremental text stream — the surface
 * AI SDK `streamText` exposes as `.textStream`, and what any non-AI-SDK consumer (chat
 * frameworks, CLIs, queues) needs to pipe a reply elsewhere. Lazily consumes the client
 * stream on first iteration and yields only assistant `text-delta` content (reasoning and
 * protocol chunks are skipped).
 */
function harnessTextStream(takeClientStream: () => Promise<ReadableStream>): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      const reader = (await takeClientStream()).getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          const chunk = value as { readonly type?: string; readonly delta?: string };
          if (chunk?.type === "text-delta" && typeof chunk.delta === "string") {
            yield chunk.delta;
          }
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

export function streamHarness<TInput = unknown, TExtraBody = unknown>(
  options: StreamHarnessOptions<TInput, TExtraBody, CodeFlowValue> & { codeFlow: CodeFlowTurn },
): StreamHarnessResult<CodeFlowValue>;
export function streamHarness<TOutput = string, TInput = unknown, TExtraBody = unknown>(
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
): StreamHarnessResult<TOutput>;
export function streamHarness<TOutput = string, TInput = unknown, TExtraBody = unknown>(
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
): StreamHarnessResult<TOutput> {
  const run = startStreamHarness<TOutput, TInput, TExtraBody>(options);
  const text = run.started.then((started) => started.text);
  const output = run.started.then((started) => started.output);
  text.catch(() => {});
  output.catch(() => {});
  let clientStreamUsed = false;
  const takeClientStream = async () => {
    const started = await run.started;
    if (clientStreamUsed) {
      return new ReadableStream({
        start(controller) {
          controller.error(new Error("streamHarness UI message stream can only be consumed once"));
        },
      });
    }
    clientStreamUsed = true;
    return started.clientStream;
  };

  return {
    text,
    output,
    textStream: harnessTextStream(takeClientStream),
    toUIMessageStream: () => proxyReadableStream(takeClientStream()),
    toUIMessageStreamResponse: (responseOptions) =>
      createUIMessageStreamResponse({
        ...(responseOptions ?? {}),
        stream: proxyReadableStream(takeClientStream()) as ReadableStream<any>,
      }),
    finished: run.finished,
  };
}

function startStreamHarness<TOutput, TInput, TExtraBody>(
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
): { started: Promise<StartedStream<TOutput>>; finished: Promise<StreamHarnessTurnFinished> } {
  let resolveStarted!: (started: StartedStream<TOutput>) => void;
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<StartedStream<TOutput>>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });

  const finished = options.continueTurn === undefined
    ? runStreamHarnessTurn(options, undefined, resolveStarted, rejectStarted)
    : withSavedTurn(options, saved => runStreamHarnessTurn(options, saved, resolveStarted, rejectStarted));
  finished.catch(rejectStarted);
  return { started, finished };
}

async function runStreamHarnessTurn<TOutput, TInput, TExtraBody>(
  turnOptions: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
  saved: SavedTurn | undefined,
  resolveStarted: (started: StartedStream<TOutput>) => void,
  rejectStarted: (error: unknown) => void,
): Promise<StreamHarnessTurnFinished> {
  const called = withTurnMessages(turnOptions);
  const session =
    typeof called.session === "object"
      ? called.session
      : await getOrCreateSession(called.harness, called.session, called.extraBody);
  // The harness's per-turn hook decides this turn's model and prompt, now that its session is known.
  const hooked = await withTurnOptions(called, session, saved === undefined ? undefined : savedTurnDecision(saved));
  // Step, cost and time limits: the deadline joins the caller's abort signal, so tools see it too.
  const limits = createTurnLimiter(
    hooked.turnLimits ?? hooked.harness.config.turnLimits,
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
  const downloadFile = attachmentDownload(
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
  const turnId = saved?.turn.turnId ?? useTurnId(turnOptions.reservedTurnId);
  const runId = saved?.start.runId ?? options.runId ?? createEventId();
  const durability =
    options.sessionLog ?? baseConfig.sessionLog;
  const onTraceError = options.onTraceError ?? baseConfig.onTraceError;
  const priorEvents = await durability?.priorEvents?.({ runId }) ?? [];
  // A cut-off turn's journal has its model answers, whatever the log says about them.
  const priorModelEvents = (saved === undefined ? priorEvents : []) as readonly DurableHarnessEvent[];
  const recording = turnRecording(baseConfig.host, { sessionId: session.id, turnId }, saved);

  return baseConfig.host.runExclusive(session, { turnId }, async () => {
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
    // unrecorded and the finished stream cannot be mistaken for a successful turn.
    const records = requiredRecords<PreparedTurnEvent>();
    let callbackSequence = 0;
    let lastStartedModelStep: StartedModelStep | undefined;
    // AI SDK 7 tool-execution events omit the step number; track the step the model is on.
    let currentModelStepNumber: number | undefined;
    let recorder: TurnRecorder | undefined;
    let stepControls: ReturnType<typeof turnStepControls> | undefined;
    let agentTurn: ReturnType<typeof createAgentTurn<TExtraBody>> | undefined;
    const modelSteps = new Map<number, StartedModelStep>();
    // Each model tool call's trusted position in its step, read by tools such as `checkpoint`.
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
      const checkInvocation = async (preparing: boolean) => {
        records.throwIfFailed();
        options.abortSignal?.throwIfAborted();
        await options.beforeInvocation?.();
        await guardSnapshotInvocation(options, preparing);
        records.throwIfFailed();
        options.abortSignal?.throwIfAborted();
      };
      const beforeInvocation = () => checkInvocation(false);
      // These checks precede internal SDK preparation. The model wrapper and
      // snapshot tool adapters hold the live checks at their actual boundaries.
      const beforePrepare = snapshot?.boundaryAuthority ? () => checkInvocation(true) : undefined;
      // Before the host adds its own tools to the installed ones.
      const toolChecks = snapshotToolChecks(options);
      const budget = await logicalTurnBudget({ modelBilling: config.host.modelBilling?.bind(config.host), withModelAttempt: config.host.withModelAttempt?.bind(config.host), limits: options.turnLimits ?? config.turnLimits, services: prepared.orchestration ?? config.host.durable, sessionId: session.id, runId, priorEvents, beforeInvocation, ...(beforePrepare ? { beforePrepare } : {}), resumed: saved !== undefined, interrupted: saved !== undefined, budgetRef: saved?.start.budgetRef, ...(options.abortSignal ? { signal: options.abortSignal } : {}) });

      const traceOptions = resolveTraceOptions(config.trace, options.trace);
      const warnings: HarnessWarning[] = [];
      const emitTurnEvent = (event: PreparedTurnEvent, context?: HarnessEventContext) =>
        emitHarnessEvent(
          prepared!,
          session,
          withTurnId(event, turnId),
          traceOptions,
          nextCallbackSequence,
          options,
          { runId, durability, onTraceError },
          context,
        );
      const commitTerminalPersistence = () => snapshot?.capabilities?.commitAttachedMemory?.()
        ?? prepared!.commitPersistentDirs({ emit: emitTurnEvent });
      // Protected hooks cannot use the ordinary request/response records. Send only
      // operational metadata through the trace path, with no replay payload or content.
      const emitProtectedSpan = (event: PreparedTurnEvent) =>
        emitHarnessEvent(prepared!, session, withTurnId(event, turnId), traceOptions,
          nextCallbackSequence, options, { runId, onTraceError });
      emitTurnEventForDispose = emitTurnEvent;
      const agentFiles = createEventedFileWriter(prepared.files, emitTurnEvent, {
        defaultSource: "agent",
        traceOptions,
      });
      const resumed = saved === undefined ? undefined : savedAsParkedTurn(saved);
      const shapeContext = snapshot?.runFlow || options.codeFlow ? undefined : turnShapeContext(
        config.inputTypes, resumed?.type ?? (options.messages === undefined ? options.type : undefined), options.output,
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
          await emitTurnEvent({
            type: "harness.session.completed", turnId, payload: { sessionId: session.id, turnId },
          });
          await setSessionState(session, "idle");
        };
        const reply = snapshot?.runFlow
          ? await snapshot.runFlow({ turnId, runId }, options.input === undefined ? latestCodeHookUserText(options.messages) ?? null : options.input,
            options.abortSignal, beforeDelivery, turnToolBudget(config.workflowBudgets, warnings))
          : await runTurnCodeFlow(options.codeFlow!, {
            runId, caller: { sessionId: session.id, turnId }, signal: options.abortSignal,
            beforeUse: beforeInvocation, beforeDelivery, emit: emitTurnEvent,
          });
        resolveStarted({
          clientStream: uiMessageStreamFromText(reply.text),
          text: Promise.resolve(reply.text),
          output: Promise.resolve(reply.output as TOutput),
        });
        return {
          status: "completed", session, artifacts: [], trace: prepared.trace,
          persistence: codeFlowTurnPersistence, commitManual: async () => codeFlowTurnPersistence, warnings,
        };
      }
      if (snapshot?.capabilities && (!snapshot.boundaryAuthority || snapshot.capabilities.hasMemory)) {
        await (beforePrepare ?? beforeInvocation)();
        await snapshot.capabilities.mountMemory(turnId, emitTurnEvent, saved?.folders);
      }
      await prepared.loadPersistentDirs({ emit: emitTurnEvent, changes: saved?.folders });

      const resolvedTools = options.connectorTools === undefined
        ? config.tools as ToolSet
        : resolveConnectorTools(config.tools as ToolSet, options.connectorTools);
      // Narrow the structure-derived toolset by the connector's optional allow/deny policy.
      const policyTools = applyConnectorToolPolicy(resolvedTools, options.toolPolicy);
      // Abstract tools (declared without an execute) are structural placeholders that become live
      // only on a connector that implements them; they must never be offered to the model on a
      // plain run. resolveConnectorTools already drops them on connector-loaded runs, so this
      // double-filters harmlessly there while making the documented rule hold for plain
      // streamHarness / REPL runs too.
      const { executable: configuredTools, hidden: hiddenAbstractTools } =
        partitionExecutableTools(policyTools);
      for (const hiddenTool of Object.keys(hiddenAbstractTools)) {
        warnings.push(abstractToolHiddenWarning(hiddenTool));
      }
      // Durable refs for the hidden abstract tools, in the same shape `durableModelRequest` records.
      // Threaded into `findModelReplay` so it can reconstruct a pre-abstract-filter recording's hash.
      const hiddenAbstractToolRefs = toolRefsForDurableRequest(hiddenAbstractTools);

      if (
        config.mcp !== undefined &&
        options.prepareStep === undefined &&
        options.connectorTools === undefined &&
        options.toolPolicy === undefined
      ) {
        const replayedOutput = replayedSimpleModelOutput<TOutput>(
          findSingleCompletedModelReplay(priorModelEvents),
          options.output,
        );
        if (replayedOutput !== undefined) {
          resolveStarted({
            clientStream: uiMessageStreamFromText(replayedOutput.text),
            text: Promise.resolve(replayedOutput.text),
            output: Promise.resolve(replayedOutput.output),
          });

          const persistence = await commitTerminalPersistence();
          if (persistence.status === "failed") {
            const error: PersistenceError = { session, failedCommits: persistence.failedCommits };
            await config.onPersistenceError?.(error);
            await options.onPersistenceError?.(error);
          }

          await emitTurnEvent({
            type: "harness.session.completed",
            turnId,
            payload: { sessionId: session.id, turnId },
          }, parsed(replayedOutput.output, replayedOutput.text));
          await setSessionState(session, "idle");

          return {
            status: "completed",
            session,
            artifacts: await listTerminalArtifacts(session, warnings),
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
        baseTools: configuredTools,
        guardStepTools: options.toolGate !== undefined,
        triggerTools: triggers.tools,
        session,
        turnId,
        orchestration: prepared.orchestration ?? config.host.durable,
        taskControlMode: prepared.taskControlMode,
        shellTaskRecords: recording.shellTasks,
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
        : createTurnToolGate(options.toolGate, turnToolOrigins(assembled, configuredTools, options.connectorTools));
      warnings.push(...assembled.warnings);
      await prepared.stageSkills(resolvedSkills);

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
      // Each reply gets an id, so an app can save and update it by id as it streams.
      const newMessageId = (protectedCode ? undefined : options.uiMessageStream?.generateMessageId) ?? (() => `msg_${randomUUID()}`);
      let messageId: string | undefined;
      if (!protectedCode) {
        const lastMessage = options.messages?.at(-1);
        messageId = saved?.start.messageId ?? (saved === undefined && lastMessage?.role === "assistant" ? lastMessage.id : newMessageId());
        recorder = await recording.begin({
          prepared, persistentDirs: config.persistentDirs, snapshot,
          start: {
            runId, parentEventId: agentParentEventId, messageId,
            system: snapshot?.registry.hasAttachedMemory ? parkedSystem : built.system,
            messages: built.messages,
            type: resumed?.type ?? options.type,
            pin: options.turnPin,
            metadata: options.turnMetadata,
            budgetRef: budget?.ref,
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
      if (options.connector !== undefined) {
        toolContext.connector = options.connector;
      }
      const controls = stepControls = turnStepControls({
        enabled: true, registry: snapshot?.registry,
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
        config, model: config.model, tools: configuredTools, activeTools: options.activeTools,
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
      const inbox = controls.prepareInbox(guardedModelPrepareStep(prepareStep, records), options.inbox, {
        messages: built.messages, instructions: built.system, tools, signal: options.abortSignal,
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
      const contextRuntime = contextPolicy ? await resolveContextRuntime({
        ...(config.host.contextCompaction ? { host: config.host.contextCompaction } : {}),
        sessionId: session.id, runId, model: turnModel, fallbackScope: config.host, beforeSummary: beforeInvocation,
        ...(typeof config.model !== "string" && guardedModel ? { localSummaryModel: guardedModel } : {}),
        ...(!config.host.contextCompaction && contextPolicy.summaryModel !== "same" &&
          typeof summaryModel === "object" && summaryModel ? { contextSummaryModel: invocationGuard.wrapModel(summaryModel) } : {}),
        ...(config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }),
      }) : undefined;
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
        resolveStarted({
          clientStream: uiMessageStreamFromText(replayedOutput.text),
          text: Promise.resolve(replayedOutput.text),
          output: Promise.resolve(replayedOutput.output),
        });

        const persistence = await commitTerminalPersistence();
        if (persistence.status === "failed") {
          const error: PersistenceError = { session, failedCommits: persistence.failedCommits };
          await config.onPersistenceError?.(error);
          await options.onPersistenceError?.(error);
        }

        // The sandbox is disposed before the turn closes, so its usage event lands inside
        // the turn's trace.
        await disposeTurnRuntime(turnRuntime, emitTurnEvent);
        turnRuntime = undefined;
        await emitTurnEvent({
          type: "harness.session.completed",
          turnId,
          payload: { sessionId: session.id, turnId },
        }, parsed(replayedOutput.output, replayedOutput.text));
        await setSessionState(session, "idle");

        return {
          status: "completed",
          ...(closingReplay === undefined ? {} : { stopReason: "step-limit" as const }),
          session,
          artifacts: await listTerminalArtifacts(session, warnings),
          trace: prepared.trace,
          persistence,
          commitManual: createManualCommit(prepared, session, emitTurnEvent, options),
          warnings,
        };
      }
      let streamWarnings: unknown[] | undefined;
      let softStopReason: "step-limit" | "stop-condition" | undefined;
      const explicitSnapshot = snapshot?.registry.stepPolicy === "explicit";
      const snapshotWorkflowSteps = explicitSnapshot ? snapshot.registry.workflowStepLimit : undefined;
      const toolBudgetStop = explicitSnapshot ? snapshotToolBudgetStop(config.workflowBudgets.maxToolCallsPerTurn) : undefined;
      const settingsStop = explicitSnapshot || snapshot?.snapshot.format === 1
        ? snapshotSettingsStepStop(config.host.snapshotSettingsStepLimit, limits.maxSteps, snapshotWorkflowSteps) : undefined;
      // Installed hooks keep precedence. The host stop only shortens the verified
      // stream loop; the independent owner limiter and parking still settle it.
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
      const result = callStreamText({
        promptCaching: config.promptCaching !== false,
        model: turnModelHandle,
        system,
        messages: built.messages,
        downloadFile,
        tools,
        output: outputSpec,
        temperature: options.temperature,
          maxOutputTokens: config.maxOutputTokens,
        abortSignal: options.abortSignal,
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
          const model = eventModel(event, config.model);
          if (protectedCode) {
            const occurrenceId = createEventId();
            lastStartedModelStep = { stepNumber: stepNumber + 1, callId: occurrenceId, occurrenceId, model, startedAt: Date.now() };
            modelSteps.set(stepNumber, lastStartedModelStep);
            await emitProtectedSpan({ type: "harness.model.called", occurrenceId, stepId: stepIdFor(stepNumber),
              metadata: { contentProtected: true, stepNumber: stepNumber + 1, model: modelMetadata(model) } });
            return;
          }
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
          if (protectedCode) {
            const started = modelSteps.get(stepNumber);
            if (!started) return;
            modelSteps.delete(stepNumber);
            if (lastStartedModelStep === started) lastStartedModelStep = undefined;
            const { inputTokens, outputTokens, inputTokenDetails, outputTokenDetails } = event.usage;
            const { noCacheTokens, cacheReadTokens, cacheWriteTokens } = inputTokenDetails;
            await emitProtectedSpan({ type: "harness.model.responded", occurrenceId: started.occurrenceId, stepId: stepIdFor(stepNumber),
              metadata: { contentProtected: true, stepNumber: started.stepNumber, model: modelMetadata(started.model), finishReason: event.finishReason,
                usage: { inputTokens, outputTokens, inputTokenDetails: { noCacheTokens, cacheReadTokens, cacheWriteTokens },
                  outputTokenDetails: { reasoningTokens: outputTokenDetails.reasoningTokens } } } });
            return;
          }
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
            if (contextRuntime && contextInput) await recordContextInputUsage(contextRuntime, contextInput, event, options.abortSignal);
            await options.inbox?.modelResponded?.({ stepNumber, occurrenceId: started.occurrenceId });
            controls.completed(event);
          } catch (error) {
            const terminalError = error instanceof HarnessTerminalStageError
              ? error
              : new HarnessTerminalStageError("model_responded", { cause: error });
            // A later step stops at its prepareStep, which fails the stream.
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
          // A turn that continued a parked one runs again the calls that waited in `ask`, before its first model step.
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
          if (replay.kind !== "none" || recorder?.hasEvents(currentModelStepNumber ?? -1)) {
            return;
          }
          if (protectedCode) {
            return emitProtectedSpan({ type: "harness.tool_call.started", occurrenceId,
              metadata: { toolCallId: occurrenceId, toolName: event.toolCall.toolName, caller: "model" } });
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
          if (!records.ran(event.toolCall.toolCallId) || recorder?.hasEvents(currentModelStepNumber ?? -1)) {
            return;
          }
          const state = toolReplayStates.get(event.toolCall.toolCallId);
          if (state?.replay.kind === "completed" || state?.replay.kind === "failed") {
            // The restart can have come between a call's saved outcome and the event about it.
            if (!state.journaled || hasPriorEvent(state.occurrenceId, "harness.tool_call.succeeded", "harness.tool_call.failed")) return;
          }
          const occurrenceId = state?.occurrenceId ?? toolOccurrenceId(event);
          if (protectedCode) {
            return emitProtectedSpan({ type: event.success ? "harness.tool_call.succeeded" : "harness.tool_call.failed", occurrenceId,
              metadata: { toolCallId: occurrenceId, toolName: event.toolCall.toolName, caller: "model",
                ...(event.success ? {} : { error: { name: "ToolCallError", message: "Tool call failed." } }) } });
          }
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
        onEnd: (event) => {
          streamWarnings = event.warnings as unknown[] | undefined;
        },
      });

      let uiMessageStreamError: unknown;
      const formatUiMessageStreamError = protectedCode ? undefined : options.uiMessageStream?.onError;
      // The UI converter shares its error callback between failed tools and failed model calls.
      // Mark only local tool failures on the UI copy, without exposing their original error.
      const uiSource = downloadFile === undefined ? result.stream : result.stream.pipeThrough(
        new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
          transform(part, controller) {
            if (attachmentRead && (part.type === "tool-error" || (part.type === "tool-call" && part.invalid)) &&
                !part.providerExecuted && tools[part.toolName]?.type !== "provider" &&
                typeof tools[part.toolName]?.execute === "function" &&
                !(part.error instanceof HarnessTurnLimitError)) {
              controller.enqueue({ ...part, error: new AttachmentTurnToolError(`The ${part.toolName} tool failed.`) });
              return;
            }
            controller.enqueue(part);
          },
        }),
      );
      const uiStream = toUIMessageStream({
        stream: uiSource,
        originalMessages: saved === undefined ? options.messages ?? [] : [],
        sendReasoning: options.uiMessageStream?.sendReasoning,
        generateMessageId: () => messageId ?? newMessageId(),
        onError: (error: unknown) => {
          if (error instanceof AttachmentTurnToolError) return formatUiMessageStreamError?.(error) ?? "An error occurred.";
          uiMessageStreamError = attachmentRead && !(error instanceof HarnessTurnLimitError)
            ? new Error("The attachment model request failed.")
            : error;
          return formatUiMessageStreamError?.(uiMessageStreamError) ?? "An error occurred.";
        },
      } as any) as ReadableStream<any>;
      const [clientStream, finishStream] = protectedCode ? [undefined, uiStream] : uiStream.tee();
      const collected = collectUIMessageStream(finishStream, () => uiMessageStreamError);
      const textPromise = collected.then((value) => value.text);
      const outputPromise = collected.then((value) =>
        outputSpec === undefined
          ? (value.text as TOutput)
          : parseStreamOutput(outputSpec, value.text),
      );
      textPromise.catch(() => {});
      outputPromise.catch(() => {});
      if (clientStream) resolveStarted({ clientStream, text: textPromise, output: outputPromise });

      let collectedValue: Awaited<typeof collected>;
      let steps: Awaited<typeof result.steps>;
      try {
        collectedValue = await collected;
        steps = await result.steps;
      } catch (error) {
        if (records.failure !== undefined) throw records.failure.error;
        throw limits.exceeded() ?? error;
      }
      stepControls?.close();
      await settleRequiredRecords(records, steps.length - 1, emitTurnEvent);
      // A step or cost limit stopped the model while it still wanted to call tools.
      const limited = limits.exceeded();
      if (limited !== undefined) throw limited;
      const found = parkedResultFromSteps(steps);
      const orchestration = prepared.orchestration ?? config.host.durable;
      // Tools that waited in `ask` park the turn on their step's one continuation.
      const waiting = found === undefined || orchestration === undefined
        ? undefined
        : await waitingPark({ services: orchestration, sessionId: session.id, turnId, steps });
      const parked = found === undefined || waiting === undefined
        ? found
        : { ...found, continuationId: waiting.continuationId, pending: waiting.pending };
      if (parked !== undefined && orchestration !== undefined) {
        const waitingCalls = waiting?.record.waits.filter(wait => wait.rerun).map(wait => wait.parkedToolCallId) ?? [];
        // resumeParked continues it, as a generateHarness turn.
        await saveParkedTurn({
          services: orchestration,
          session,
          continuationId: parked.continuationId,
          system: snapshot?.registry.hasAttachedMemory ? parkedSystem : built.system,
          // Every step's messages: `response.messages` holds only the last step's.
          messages: inbox.withArrived([...built.messages, ...(await result.responseMessages)]),
          type: resumed?.type ?? options.type,
          pin: options.turnPin,
          snapshotReceipts: snapshot?.capabilities?.receipts(),
          metadata: options.turnMetadata,
          agentPins: [...(agentTurn?.pins(waitingCalls) ?? []), ...(recorder?.savedPins(stepIdFor(steps.length - 1), waitingCalls) ?? [])],
          ...(budget === undefined ? {} : { budgetRef: budget.ref }),
        });
        if (waiting !== undefined) await recordWaitingPark(waiting, orchestration);
      }
      if (saved?.start.continuationId !== undefined) {
        await closeParkedTurn(requireOrchestration(orchestration), saved.start.continuationId);
      }
      if (!protectedCode) warnings.push(...providerWarnings(streamWarnings));

      // The model can continue after check-in. Keep the workspace alive through the
      // final writes before taking the turn's persistence snapshot and disposing it.
      await shellTasks?.drain();
      const persistence = await commitTerminalPersistence();
      if (persistence.status === "failed") {
        const error: PersistenceError = { session, failedCommits: persistence.failedCommits };
        await config.onPersistenceError?.(error);
        await options.onPersistenceError?.(error);
      }

      // The sandbox is disposed before the turn closes, so its usage event lands inside the
      // turn's trace.
      await disposeTurnRuntime(turnRuntime, emitTurnEvent);
      turnRuntime = undefined;
      const reply = protectedCode === undefined || parked !== undefined
        ? undefined : await protectedCode.beforeReply(steps.at(-1)?.text || undefined);
      const protectedArtifacts = reply === undefined ? undefined : await listTerminalArtifacts(session, warnings);
      if (reply) {
        await setSessionState(session, "idle");
        // Keep the fresh check adjacent to release. Terminal tracing follows so a
        // refused presentation can close the existing trace as failed.
        await reply.confirmDelivery();
        options.abortSignal?.throwIfAborted();
        resolveStarted({
          clientStream: codeHookUiStream(reply, options.uiMessageStream?.generateMessageId),
          text: Promise.resolve(reply.text),
          output: Promise.resolve(reply.text as TOutput),
        });
      }
      const subAgentUsage = agentTurn?.usage();
      await emitTurnEvent({
        type: "harness.session.completed",
        turnId,
        payload: { sessionId: session.id, turnId, ...(subAgentUsage === undefined ? {} : { subAgentUsage }) },
        ...(subAgentUsage === undefined ? {} : { metadata: { subAgentUsage } }),
      }, shapeContext === undefined || protectedCode || parked !== undefined ? undefined
        : await outputPromise.then(output => parsed(output, collectedValue.text), () => undefined));
      if (!reply) await setSessionState(session, "idle");

      if (parked !== undefined) {
        return {
          ...parked,
          session,
          artifacts: await listTerminalArtifacts(session, warnings),
          trace: prepared.trace,
          warnings: protectedCode ? warnings : [...warnings, ...collectedValue.warnings],
        };
      }

      const artifacts = protectedArtifacts ?? await listTerminalArtifacts(session, warnings);
      const snapshotSettingsStepLimit = settingsStop?.reached();
      const snapshotToolCallLimit = toolBudgetStop?.exhausted();
      const stopReason = closing.reason() ?? softStopReason;
      return {
        status: "completed",
        ...(reply?.declaredOutput === undefined ? {} : { declaredOutput: reply.declaredOutput }),
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(snapshotSettingsStepLimit === undefined ? {} : { snapshotSettingsStepLimit }),
        ...(snapshotToolCallLimit === undefined ? {} : { snapshotToolCallLimit }),
        session,
        artifacts,
        trace: prepared.trace,
        persistence,
        commitManual: createManualCommit(prepared, session, emitTurnEvent, options),
        warnings: protectedCode ? warnings : [...warnings, ...collectedValue.warnings],
      };
    } catch (caught) {
      stepControls?.close();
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
      rejectStarted(error);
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
          if (lastStartedModelStep) {
            const { occurrenceId, stepNumber, model, callId, startedAt } = lastStartedModelStep;
            const durationMs = Date.now() - startedAt;
            await emitHarnessEvent(
              prepared,
              session,
              {
                type: "harness.model.failed",
                occurrenceId,
                turnId,
                stepId: stepIdFor(stepNumber - 1),
                ...(protectedCode ? { metadata: { model: modelMetadata(model), stepNumber, durationMs,
                  error: { name: "ModelCallError", message: "Model call failed." } } } : modelFailedEventData({
                  callId, stepNumber, model, durationMs, reasoning: reasoning.failed(stepNumber - 1), error,
                })),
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
      await recording.end();
      stopParamsRefresh?.();
      snapshot?.capabilities?.releaseAttachedMemory();
      limits.dispose();
      // Dispose the environment first: closing MCP can throw on the success path, and the
      // sandbox child process must be reaped regardless. Normally it is already gone (both
      // paths above dispose before their terminal event); this covers a turn that parked.
      await disposeTurnRuntime(turnRuntime, emitTurnEventForDispose);
      await disposePreparedTurn(prepared, emitTurnEventForDispose);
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
  });
}

async function closeResolvedMcpGateway(
  resolvedMcp: ResolvedHarnessMcpGateway | undefined,
  options: { suppressErrors: boolean },
): Promise<void> {
  if (resolvedMcp === undefined) {
    return;
  }
  if (!options.suppressErrors) {
    await resolvedMcp.close();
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

function uiMessageStreamFromText(text: string): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "text-1" });
      controller.enqueue({ type: "text-delta", id: "text-1", delta: text });
      controller.enqueue({ type: "text-end", id: "text-1" });
      controller.close();
    },
  });
}

function callStreamText(options: {
  promptCaching: boolean;
  model: Parameters<typeof streamText>[0]["model"];
  system: string;
  messages: Parameters<typeof streamText>[0]["messages"];
  downloadFile?: Parameters<typeof streamText>[0]["experimental_download"];
  tools: ToolSet;
  output?: Output.Output<unknown> | undefined;
  temperature?: Parameters<typeof streamText>[0]["temperature"];
  maxOutputTokens?: Parameters<typeof streamText>[0]["maxOutputTokens"] | undefined;
  abortSignal?: AbortSignal | undefined;
  stopWhen?: Parameters<typeof streamText>[0]["stopWhen"];
  prepareStep?: Parameters<typeof streamText>[0]["prepareStep"];
  toolChoice?: Parameters<typeof streamText>[0]["toolChoice"];
  activeTools?: Parameters<typeof streamText>[0]["activeTools"];
  providerOptions?: Parameters<typeof streamText>[0]["providerOptions"];
  headers?: Parameters<typeof streamText>[0]["headers"];
  maxRetries?: Parameters<typeof streamText>[0]["maxRetries"];
  onToolExecutionStart?: Parameters<typeof streamText>[0]["onToolExecutionStart"];
  onToolExecutionEnd?: Parameters<typeof streamText>[0]["onToolExecutionEnd"];
  onStepStart?: Parameters<typeof streamText>[0]["onStepStart"];
  onStepEnd?: Parameters<typeof streamText>[0]["onStepEnd"];
  onEnd?: Parameters<typeof streamText>[0]["onEnd"];
}) {
  const request: Record<string, unknown> = {
    model: options.model,
    instructions: options.system,
    messages: options.messages,
    tools: options.tools,
    // streamText's default onError logs every stream error to console.error. The harness
    // already reports them — the turn fails, `harness.model.failed` is traced, and the UI
    // stream carries the formatted error chunk — so the default would only duplicate them.
    onError: () => {},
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
  if (options.onEnd !== undefined) {
    request.onEnd = options.onEnd;
  }
  if (options.promptCaching) {
    withPromptCaching(request);
  }
  if (options.downloadFile !== undefined) {
    request.experimental_download = options.downloadFile;
  }
  return streamText(request as Parameters<typeof streamText>[0]);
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

function stageOptions<TInput, TExtraBody, TOutput>(
  messages: UIMessage[],
  session: HarnessSession,
  files: PreparedTurn<TExtraBody>["files"],
  emit: (event: PreparedTurnEvent) => Promise<void>,
  config: Harness<any, TExtraBody>["config"],
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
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
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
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
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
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
  options: StreamHarnessOptions<TInput, TExtraBody, TOutput>,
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
  stopWhen: Parameters<typeof streamText>[0]["stopWhen"],
  limit: StopCondition<any> | undefined,
  onSoftStop: ((reason: "step-limit" | "stop-condition") => void) | undefined,
  maxModelSteps: number | undefined,
  connect: (event: { steps: readonly unknown[] }) => boolean,
): Parameters<typeof streamText>[0]["stopWhen"] {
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
  prepareStep: Parameters<typeof streamText>[0]["prepareStep"],
  baseSystem: string,
  runtime: Pick<HarnessSandbox, "systemHints">,
  activeTools: readonly string[] | undefined,
  snapshot = false,
): Parameters<typeof streamText>[0]["prepareStep"] {
  if (snapshot || prepareStep === undefined) {
    return prepareStep;
  }

  return (async (event: Parameters<NonNullable<Parameters<typeof streamText>[0]["prepareStep"]>>[0]) => {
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
  }) as Parameters<typeof streamText>[0]["prepareStep"];
}

function guardedModelPrepareStep(
  prepareStep: Parameters<typeof streamText>[0]["prepareStep"],
  records: Pick<RequiredRecords<unknown>, "throwIfFailed">,
): NonNullable<Parameters<typeof streamText>[0]["prepareStep"]> {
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

function eventModel(event: unknown, fallback: Parameters<typeof streamText>[0]["model"]): EventModel {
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
): StreamHarnessCompletedResult["commitManual"] {
  let commit: ReturnType<StreamHarnessCompletedResult["commitManual"]> | undefined;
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

async function collectUIMessageStream(
  stream: ReadableStream<any>,
  uiMessageStreamError?: () => unknown,
): Promise<{ text: string; warnings: HarnessWarning[] }> {
  const reader = stream.getReader();
  let text = "";
  const warnings: HarnessWarning[] = [];

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return { text, warnings };
      }

      if (value?.type === "text-delta" && typeof value.delta === "string") {
        text += value.delta;
      }
      if (value?.type === "error") {
        throw uiMessageStreamErrorValue(uiMessageStreamError?.(), value.errorText);
      }
      if (value?.type === "stream-start" && Array.isArray(value.warnings)) {
        warnings.push(...providerWarnings(value.warnings));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function uiMessageStreamErrorValue(cause: unknown, errorText: unknown): Error {
  if (cause instanceof Error) {
    return cause;
  }
  if (cause !== undefined) {
    return new Error(errorValueText(cause));
  }
  if (typeof errorText === "string" && errorText.length > 0) {
    return new Error(errorText);
  }
  return new Error("UI message stream failed.");
}

function errorValueText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

async function parseStreamOutput<TOutput>(
  outputSpec: Output.Output<TOutput>,
  text: string,
): Promise<TOutput> {
  return outputSpec.parseCompleteOutput(
    { text },
    {
      response: {
        id: "stream",
        timestamp: new Date(),
        modelId: "stream",
      },
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      finishReason: "stop",
    } as any,
  );
}

function proxyReadableStream(streamPromise: Promise<ReadableStream>): ReadableStream {
  return new ReadableStream({
    async start(controller) {
      try {
        const stream = await streamPromise;
        const reader = stream.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            controller.enqueue(value);
          }
        } finally {
          reader.releaseLock();
        }
      } catch (error) {
        controller.error(error);
      }
    },
  });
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
