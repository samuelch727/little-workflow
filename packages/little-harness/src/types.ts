import type {
  PrepareStepFunction,
  PrepareStepResult,
  CallSettings,
  JSONValue,
  LanguageModel,
  ModelMessage,
  Output,
  StopCondition,
  Tool,
  ToolChoice,
  ToolSet,
  UIMessage,
} from "ai";
import type { HarnessReasoning } from "./reasoning.js";
import type { IFileSystem } from "just-bash";
import type { ZodType } from "zod";
import type { HarnessEventType } from "./events/names.js";
import type { HarnessSessionLog, TraceHarnessEventInput } from "./events/occurrence.js";
import type { HarnessToolCallHashInput, ToolReplay } from "./events/durability.js";
import type { HarnessMcpConfig } from "./mcp.js";
import type {
  HarnessAsyncLaunchLedger,
  HarnessAsyncTaskQueueLedger,
  HarnessContinuationLedger,
  HarnessPreparedWorkflowRunStore,
  HarnessPreparedWorkflowStore,
  HarnessResultGrantStore,
  HarnessResultStore,
  HarnessResumeQueue,
  HarnessTaskLedger,
  HarnessWakeupLedger,
  HarnessWorkflowLaunchLedger,
  HarnessWorkflowQueueLedger,
} from "./tasks/ledger.js";
import type { HarnessTraceOptions, ResolvedHarnessTraceOptions } from "./trace/types.js";
import type { HarnessAgentGroupsOptions, ResolvedHarnessAgentGroups } from "./agents/types.js";

export type JsonObject = Record<string, unknown>;
export type FileContent =
  | string
  | Uint8Array
  | ArrayBuffer
  | ReadableStream<Uint8Array>;

export type HarnessWarning = {
  code: "undefined_input_type" | "provider_warning" | "staging_warning" | "artifact_list_warning" | "policy_warning" | "mcp_server_unavailable" | "mcp_credential_not_searched";
  message: string;
  metadata?: JsonObject;
};

export type ArtifactRef = {
  id: string;
  path: string;
  bytes?: number;
  mediaType?: string;
  sha256?: string;
  metadata?: JsonObject;
};

export type TraceRef = {
  id: string;
  path?: string;
};

export type FileRef = {
  path: string;
  bytes?: number;
  mediaType?: string;
  sha256?: string;
  artifact?: ArtifactRef;
};

export type FileData = {
  path: string;
  content: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
};

export type FileEntry = {
  path: string;
  kind: "file" | "directory";
  bytes?: number;
  updatedAt?: Date;
};

export type WriteFileOptions = {
  mediaType?: string;
  source?: "user-message" | "app-context" | "tool" | "agent" | string;
  metadata?: JsonObject;
  artifact?: boolean | { name?: string; metadata?: JsonObject };
};

export type ReadFileOptions = { encoding?: "bytes" | "utf8" };
export type ListFilesOptions = { recursive?: boolean };
export type RemoveFileOptions = { recursive?: boolean };

export type FileWriter = {
  /** Known per-file content ceiling in bytes. Absent: no advertised ceiling; writes may still fail. */
  readonly limits?: { readonly maxFileBytes: number } | undefined;
  write(path: string, content: FileContent, options?: WriteFileOptions): Promise<FileRef>;
  writeText(path: string, text: string, options?: WriteFileOptions): Promise<FileRef>;
  writeJSON(path: string, value: unknown, options?: WriteFileOptions): Promise<FileRef>;
  read(path: string, options?: ReadFileOptions): Promise<FileData>;
  list(path: string, options?: ListFilesOptions): Promise<FileEntry[]>;
  remove(path: string, options?: RemoveFileOptions): Promise<void>;
};

export type HarnessSessionStatus = {
  id: string;
  state: "idle" | "queued" | "running" | "failed";
  pathKey: string;
  createdAt: string;
  updatedAt: string;
  stagedMessageIds: string[];
};

export type HarnessSession = {
  id: string;
  /**
   * Absolute directory for host-managed data this session owns, such as the event stores of
   * the workflow runs it starts. Optional for custom hosts; without it those stores resolve
   * relative to the process working directory.
   */
  dataDir?: string;
  files: FileWriter;
  artifacts: HarnessArtifactAccessor;
  /** Host-owned trace content reader (built-in hosts); custom hosts may opt in. */
  traceContent?: Pick<import("./trace/storage.js").TraceContentStore, "read">;
  trace: TraceRef;
  status(): Promise<HarnessSessionStatus>;
  setStatus(patch: Partial<HarnessSessionStatus>): Promise<void>;
  markMessageStaged(messageId: string): Promise<void>;
  /**
   * Read-only Persistent Dir prefixes are turn-scoped state resolved by the host while
   * loading Persistent Dirs; the execution environment consults them to enforce write policy.
   */
  setReadOnlyPersistentDirs(harnessDirs: readonly string[]): void;
  getReadOnlyPersistentDirs(): readonly string[];
};

export type HarnessArtifactAccessor = {
  list(): Promise<ArtifactRef[]>;
  read(path: string, options?: ReadFileOptions): Promise<FileData>;
};

export type GetOrCreateSessionOptions<TExtraBody = unknown> = {
  id?: string;
  extraBody?: TExtraBody | undefined;
  metadata?: JsonObject;
};

export type HarnessSessionManager<TExtraBody = unknown> = {
  getOrCreate(options?: GetOrCreateSessionOptions<TExtraBody>): Promise<HarnessSession>;
  get(id: string): Promise<HarnessSession | undefined>;
};

export type HarnessEvent<TEventType extends string = HarnessEventType> = {
  schemaVersion?: "lh.trace.v2";
  eventId?: string;
  sequence?: number;
  occurrenceId?: string;
  type: TEventType;
  sessionId: string;
  turnId?: string;
  stepId?: string;
  parentEventId?: string;
  timestamp: string;
  metadata?: JsonObject;
};

/** Local, in-memory context passed to event handlers, outside the durable event. */
export type HarnessEventContext = {
  /** This diagnostic was delivered to callbacks while trace recording was disabled. */
  readonly traceDisabled?: true | undefined;
  readonly turnShape?: {
    readonly inputType?: string | undefined;
    readonly inputDefinition?: Pick<HarnessInputType, "inputSchema" | "output"> | undefined;
    readonly outputOverride?: Output.Output | undefined;
  } | undefined;
  readonly parsedOutput?: { readonly value?: unknown } | undefined;
};

export type HarnessEventHandler = (event: HarnessEvent, context?: HarnessEventContext) => void | Promise<void>;

export type HarnessEventInput<TEventType extends string = HarnessEventType> = {
  type: TEventType;
  occurrenceId?: string;
  turnId?: string;
  stepId?: string;
  parentEventId?: string;
  metadata?: JsonObject;
  payload?: JsonObject;
};

export type PersistenceStatus =
  | { status: "not-configured" }
  | { status: "succeeded"; commits: PersistentDirCommitResult[] }
  | {
      status: "failed";
      commits: PersistentDirCommitResult[];
      failedCommits: PersistentDirCommitResult[];
    };

export type PersistentDirCommitResult = {
  harnessDir: string;
  commit: "after-turn" | "manual" | "read-only";
  status: "skipped" | "succeeded" | "failed";
  error?: unknown;
};

export type PersistenceError = {
  session: HarnessSession;
  failedCommits: PersistentDirCommitResult[];
};

export type InputFile = {
  name: string;
  safeName: string;
  mediaType?: string;
  content: FileContent;
};

export type StagedFile = FileRef & { originalName?: string; messageId?: string };

export type StageMessageOptions<TExtraBody = unknown> = {
  message: UIMessage;
  inputFiles: InputFile[];
  files: FileWriter;
  session: HarnessSession;
  extraBody?: TExtraBody | undefined;
  abortSignal?: AbortSignal | undefined;
};

export type StageMessageResult = {
  stagedFiles?: StagedFile[];
  notice?: string;
  metadata?: JsonObject;
};

export type HarnessChatOptions<TExtraBody = unknown> = {
  stageMessage?: (
    options: StageMessageOptions<TExtraBody>,
  ) => StageMessageResult | Promise<StageMessageResult>;
};

export type HarnessInputType<TInput = unknown, TOutput = unknown, TExtraBody = unknown> = {
  description: string;
  inputSchema?: ZodType<TInput>;
  output?: Output.Output<TOutput>;
  instructions?: string;
  toMessages?: (options: {
    input: TInput;
    extraBody?: TExtraBody | undefined;
    session: HarnessSession;
    files: FileWriter;
  }) => ModelMessage[] | Promise<ModelMessage[]>;
};

export type HarnessNetworkTransform = { headers: Record<string, string> };

export type HarnessAllowedUrl = { url: string; transform?: HarnessNetworkTransform[] };

export type HarnessAllowedUrlEntry = string | HarnessAllowedUrl;

export type HarnessHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS";

/**
 * Neutral network policy for execution environments. Structurally compatible with just-bash's
 * NetworkConfig so the default adapter passes it through unchanged, but the core types carry
 * no dependency on any particular sandbox implementation.
 */
export type HarnessNetworkPolicy = {
  allowedUrlPrefixes?: HarnessAllowedUrlEntry[];
  allowedMethods?: HarnessHttpMethod[];
  dangerouslyAllowFullInternetAccess?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  maxResponseSize?: number;
  denyPrivateRanges?: boolean;
};

export type HarnessRuntimeOptions = {
  bash?: boolean;
  python?: boolean;
  javascript?: boolean;
  network?: boolean | HarnessNetworkPolicy;
  toolBridge?: boolean;
  /** Interpreter budgets used by the built-in just-bash adapters. */
  executionLimits?: NonNullable<import("just-bash").BashOptions["executionLimits"]>;
  /** Developer-owned wall-clock limits for shell commands. */
  codeRuns?: import("./runtime/code-run-limits.js").CodeRunLimits;
};

export type HarnessWorkflowBudgets = {
  /** Per-turn model-step cap unless turnLimits.maxSteps overrides it; caller stopWhen cannot bypass it. */
  readonly maxModelSteps: number;
  /** Execution attempts per turn across steps, including nested tools; replay does not spend a call. */
  readonly maxToolCallsPerTurn: number;
  /** Concurrent execution chains per turn; nested tools share a slot and serialize siblings. */
  readonly maxConcurrentToolCalls: number;
  /** Workflow-run setting: concurrent child runs. */
  readonly maxConcurrentWorkflowRuns: number;
  /** Workflow-run setting: queued child runs. */
  readonly maxQueuedWorkflowRuns: number;
  /** Queue wait plus result deadline; abort is cooperative and cannot undo tool side effects. */
  readonly toolDeadlineMs?: number;
  /** Workflow-run setting: time a child run may wait for admission. */
  readonly queueDeadlineMs?: number;
};

export type HarnessRuntimeMount = {
  readonly mountPath: string;
  readonly backingPath: string;
  readonly mode: "rw" | "ro";
};

export type HarnessWorkspaceMount = HarnessRuntimeMount & {
  /** Emit harness.file.* change events for writes observed under this mount. */
  readonly trackChanges?: boolean;
  /**
   * Dynamic read-only harness-path prefixes enforced inside an otherwise-writable mount
   * (used for read-only Persistent Dirs resolved per turn). In-process environments
   * re-evaluate this on every write; out-of-process environments may snapshot it when they
   * start (the subprocess sandbox snapshots at worker spawn, which happens lazily on the
   * turn's first command — after persistent dirs load), so prefixes must be resolved
   * before the turn's first command runs.
   */
  readonly getReadOnlyPrefixes?: () => readonly string[];
};

/**
 * Host-neutral description of the filesystem an execution environment exposes to the agent.
 * Hosts assemble one per turn from their own storage; execution-environment factories consume
 * it without ever seeing host session internals.
 *
 * `backingPath` is a real directory on a filesystem the HOST can reach (or, with `filesystem`
 * set, a folder of that filesystem): file-change tracking (`trackChanges`) snapshots it from
 * the host process, so an execution environment on another machine must share (or mirror)
 * these paths for harness.file.* events to be observed.
 */
export type HarnessWorkspaceSpec = {
  readonly sessionId: string;
  /** Initial working directory inside the environment (typically "/session"). */
  readonly workingDir: string;
  readonly mounts: readonly HarnessWorkspaceMount[];
  /**
   * Set by hosts that keep the workspace in a just-bash filesystem instead of on disk, such
   * as `virtualHost`. Every mount's `backingPath` is then a folder of this filesystem, not a
   * directory. `justBashSandbox` mounts it directly; a sandbox that needs real directories
   * (`subprocessSandbox`, a remote machine) must refuse such a workspace.
   */
  readonly filesystem?: IFileSystem;
};

/**
 * Stable identity of a connector endpoint (the surface a run is attached to). Canonical definition
 * lives here so both the session registry and the tool-execution context share one shape; the
 * connectors package re-exports it for backwards compatibility.
 */
export type SessionConnectorEndpoint = {
  id: string;
  platform?: string;
  threadId?: string;
  userId?: string;
  label?: string;
};

export type HarnessActiveConnector = {
  id: string;
  kind: string;
  endpoint?: SessionConnectorEndpoint | undefined;
};

/** The host supplies the next session parameters for a running turn. */
export type HarnessParamsSupplier = (request: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly params: JsonObject; readonly source: "page" | "route" }>;

export type HarnessToolExecutionContext<TExtraBody = unknown> = {
  session: HarnessSession;
  files: FileWriter;
  artifacts: HarnessArtifactAccessor;
  /** Invocation-local sub-agent capability on Harness model-facing developer tools. */
  agents?: import("./sub-agents/contract.js").Agents | undefined;
  connector?: HarnessActiveConnector | undefined;
  extraBody?: TExtraBody | undefined;
  /** Refreshes session parameters for later tool calls. This call retains its `extraBody` snapshot. */
  refreshParams: () => Promise<JsonObject>;
  /** @internal Only used to take the next tool call's snapshot. */
  refreshedToolContext?: (() => { extraBody: TExtraBody } | undefined) | undefined;
  abortSignal?: AbortSignal | undefined;
  /** Trusted effect-boundary guard; failure prevents actual tool execution. */
  beforeInvocation?: () => void | Promise<void>;
  /** Send an event as this live run's owner, when the host supplies event delivery. */
  emit?: import("./triggers/contract.js").TriggerEmitter;
  /** @internal Used to keep a workflow step's repeated emissions idempotent. */
  emitTriggerEvent?: import("./triggers/contract.js").TriggerEventSink;
  toolResultSpooling?: HarnessToolResultSpoolingOptions | undefined;
  /** @internal The policy and its call observations for the current turn. */
  turnToolGate?: import("./tool-gate.js").TurnToolGate | undefined;
  /** @internal Allows nested workflow and plan steps to record their own tool calls. */
  emitStepTool?: import("./execution/tool-events.js").StepToolEmitter | undefined;
  toolReplay?: {
    get(toolCallId: string | undefined): { replay: ToolReplay; callId?: string } | undefined;
  } | undefined;
  /** @internal Where this turn keeps the files of tools' results, and what its model is shown. */
  toolFileView?: import("./tool-content.js").ToolFileView | undefined;
  /**
   * Set when a workflow step calls one of the harness's tools, as in an ad-hoc plan, a workflow
   * the agent defined, or a configured workflow: the same for the same tool and input (or `once`
   * key) in the same session, so a rerun of the step gets the same key. Pass it on to a system
   * that takes one, for example as an `Idempotency-Key` header.
   */
  idempotencyKey?: string | undefined;
  /**
   * This model call's occurrence, set only on its own execute options after the durable start.
   * An unfinished replay without its original occurrence has no safe invocation identity.
   * Workflow steps and runtime/bash calls do not inherit it.
   */
  invocationId?: string | undefined;
  /**
   * Asks a person a question and returns at once, when the harness has `humanInput`. Asking the
   * same question again in the session returns the first one, with its answer once there is one.
   */
  ask?: import("./human-input/types.js").HumanInputAsk | undefined;
};

export type HarnessRuntimeToolReplay = {
  find(candidate: Omit<HarnessToolCallHashInput, "caller"> & { caller: "runtime" }): ToolReplay;
};

export type HarnessToolResultSpoolingOptions =
  | false
  | {
      maxInlineBytes?: number;
      previewBytes?: number;
      outputDir?: string;
    };

/**
 * How a turn started, for trace readers such as LittleDB. It goes on the turn's
 * `harness.session.started` event as `triggerKind`, `triggerSource`, `triggerFrom` and
 * `triggerLabel`. A turn without one started from the app's own code.
 */
export type HarnessTrigger = {
  /** A short word: `message`, `schedule`, `api`, `cli`, `webhook`, or your own. */
  readonly kind: string;
  /** Where it came from: a connector (`whatsapp`, `email`), a schedule id, a route (`POST /loans`). */
  readonly source?: string;
  /** Who sent it, as the channel names them: a phone number, an email address, a chat handle. */
  readonly from?: string;
  /** A short label for people, such as the schedule's description or the email's subject. */
  readonly label?: string;
  /** The event occurrence that caused a trigger-started turn. */
  readonly eventId?: string;
} & Readonly<Partial<import("./triggers/contract.js").TriggerWakeContext>>;

type HarnessPrepareStepResult = Omit<NonNullable<PrepareStepResult<any>>, "reasoning"> & {
  reasoning?: HarnessReasoning | "provider-default" | undefined;
};

export type HarnessPrepareStepFunction = (options: Parameters<PrepareStepFunction<any>>[0]) =>
  | HarnessPrepareStepResult
  | undefined
  | PromiseLike<HarnessPrepareStepResult | undefined>;

export type HarnessAgentOptions = {
  /** Optional policy for admitted tool calls in this turn. */
  toolGate?: import("./tool-gate.js").ToolGate;
  contextPolicy?: false | import("./context-policy/types.js").ContextPolicy;
  progressCheck?: import("./execution/progress-check-options.js").HarnessProgressCheck;
  /** A concrete model handle for local context summaries. */
  contextSummaryModel?: LanguageModel;
  /** Immutable, admitted per-turn content. Requires an owner-installed executionRegistry. */
  executionSnapshot?: import("./execution-snapshot.js").HarnessExecutionSnapshot | import("./execution-snapshot.js").CodeToolSnapshot;
  /** Host-admitted format 2 flow for this inline turn. */
  codeFlow?: import("./code-flow/types.js").CodeFlowTurn;
  model?: LanguageModel;
  /** Requested reasoning level. Explicit default clears an inherited setting. */
  reasoning?: HarnessReasoning | undefined;
  system?: string | ModelMessage | ModelMessage[];
  runtime?: HarnessRuntimeOptions;
  temperature?: CallSettings["temperature"];
  /** Maximum completion tokens; also reserved by an enabled context policy. */
  maxOutputTokens?: CallSettings["maxOutputTokens"];
  stopWhen?: StopCondition<any> | Array<StopCondition<any>>;
  prepareStep?: HarnessPrepareStepFunction;
  toolChoice?: ToolChoice<any>;
  activeTools?: string[];
  providerOptions?: Record<string, Record<string, JSONValue | undefined>>;
  headers?: Record<string, string>;
  maxRetries?: number;
  toolResultSpooling?: HarnessToolResultSpoolingOptions;
  trace?: HarnessTraceOptions;
  /** Step, cost and time limits for the turn. See {@link import("./execution/turn-limits.js").HarnessTurnLimits}. */
  turnLimits?: import("./execution/turn-limits.js").HarnessTurnLimits;
};

/** What a `turnOptions` hook tells a turn's caller about it, such as the version that ran: JSON. */
export type HarnessTurnMetadata = { readonly [key: string]: JSONValue };

/** What a `turnOptions` hook is told about the turn about to run. */
export type HarnessTurnContext<TExtraBody = unknown> = {
  readonly sessionId: string;
  readonly session: HarnessSession;
  /** The Harness declarations available before managed content resolves. */
  readonly harness?: { readonly config: Pick<CreateHarnessOptions<ToolSet, TExtraBody>, "inputTypes"> } | undefined;
  /** The turn's `extraBody`: who is asking, as your app names them. */
  readonly extraBody?: TExtraBody | undefined;
  /** The gate supplied by the caller, if any. */
  readonly toolGate?: import("./tool-gate.js").ToolGate | undefined;
  /** How the turn started; a connector's turn names the channel and the sender in `source` and `from`. */
  readonly trigger?: HarnessTrigger | undefined;
  /**
   * Set when the turn continues a parked one, or goes on after a restart (`continueTurn`): the
   * `pin` and `metadata` its hook returned before. The turn runs the system prompt it saved then,
   * so a hook that decides something per turn (a version, say) should decide the same again from
   * `pin`. `continuationId` is the parked turn's continuation, or this turn's own id when a turn
   * that was never parked goes on after a restart.
   */
  readonly resumed?: {
    readonly continuationId: string;
    readonly pin?: unknown;
    readonly metadata?: HarnessTurnMetadata | undefined;
  } | undefined;
};

/** What a `turnOptions` hook may set for one turn: the per-run options, and an `onEvent` for this turn's events. */
export type HarnessTurnOverrides = HarnessAgentOptions & {
  onEvent?: HarnessEventHandler;
  /**
   * What the turn's caller is told about it. `onTurnStart` gets it, and the agent server sends it
   * on `turn.finished`, `turn.parked` and `turn.failed` and in `GET /sessions/:id/turn`. A continued
   * turn reports the parked turn's metadata unless its hook returns some.
   */
  metadata?: HarnessTurnMetadata;
  /**
   * What the turn was decided from, as JSON (it is saved as JSON). A turn that parks saves it with
   * its conversation, and the hook gets it back in `turn.resumed.pin` when the turn continues,
   * after a restart too.
   */
  pin?: unknown;
};

/** A turn about to run, as `onTurnStart` is told it. */
export type HarnessTurnStart = {
  readonly sessionId: string;
  readonly turnId: string;
  /** What the harness's `turnOptions` hook returned as `metadata`, if anything. */
  readonly metadata?: HarnessTurnMetadata;
};

/**
 * Decide a turn's model, system prompt and other per-run options from its session, for example
 * the version of the agent LittleDB says this session runs. Awaited once per turn, before the
 * turn starts, on every path that runs one: `generateHarness`, `streamHarness`, connectors,
 * schedules and `little-harness start`. Options a call passes itself win.
 */
export type HarnessTurnOptions<TExtraBody = unknown> = (
  turn: HarnessTurnContext<TExtraBody>,
) => HarnessTurnOverrides | void | Promise<HarnessTurnOverrides | void>;

export type HarnessMemorySource<TExtraBody = unknown> =
  | string
  | { kind: "projectDir"; path: string }
  | ((options: { extraBody?: TExtraBody | undefined }) =>
      string | { kind: "projectDir"; path: string });

/**
 * Where a memory lives when it is not a Local Host folder: a service such as a knowledge base.
 * It is a Persistent Dir: `load` returns the files to mount for the turn, and `store` receives
 * what the turn changed (`changes.created`, `changes.updated`, `changes.deleted`, as paths
 * relative to the memory's `harnessDir`). A file the model deleted is a memory it forgot.
 */
/** Pins selected by the backing store for this turn's exact view of a copy. */
export type HarnessMemoryPin = { path: string; by?: string | undefined; at?: number | undefined };

export type HarnessMemoryBackend<TExtraBody = unknown> = {
  /** Ask the host to pass the prepared turn's ID to load and store. */
  includeTurnId?: true;
  load: (options: PersistentDirLoadOptions<TExtraBody>) => Promise<PersistentDirLoadResult> | PersistentDirLoadResult;
  /** Check the proposed diff without storing it. `checkDocument` marks a tool that wrote a document line. */
  checkPins?: (options: PersistentDirStoreOptions<TExtraBody> & { checkDocument?: true }) => Promise<string | undefined>;
  store?: (options: PersistentDirStoreOptions<TExtraBody>) => Promise<void> | void;
};

export type HarnessMemoryOptions<TExtraBody = unknown> = {
  /** A localDir source: on disk for localHost, in dataFs for virtualHost. Pass this or `backend`. */
  sourceDir?: HarnessMemorySource<TExtraBody>;
  /** A memory kept somewhere else. Pass this or `sourceDir`. */
  backend?: HarnessMemoryBackend<TExtraBody>;
  /** Where the model sees the memory. Default: `/persistent/memory`. */
  harnessDir?: string;
  /** What the memory holds, shown to the model every turn, such as "The bank's lending rules." */
  description?: string;
  commit?: "after-turn" | "manual" | "read-only";
  /**
   * Who may change this memory, decided each turn from the turn's `extraBody`. When it returns
   * false the memory is mounted read-only for the turn, the model is told so, and nothing is
   * stored. Default: anyone.
   */
  canWrite?: (options: { extraBody?: TExtraBody | undefined }) => boolean | Promise<boolean>;
  /** Tell the model when edits or pin requests need a person's approval. The backend handles review. */
  savePolicy?: { readonly waits: boolean; readonly pinsWait: boolean };
  /** Guidance shown with this memory every turn, up to 4096 characters. */
  instructions?: string;
  /** Guidance shown when the built-in memory skill is read, up to 6000 characters. */
  guide?: string;
  /** Most bytes of the file list shown every turn. Default: 8000. */
  maxIndexBytes?: number;
  /** Maximum number of files always in view. Default: 8. */
  maxPinned?: number | undefined;
  /** Maximum UTF-8 bytes of pinned body text always in view. Default: 4000. */
  maxPinnedBytes?: number | undefined;
  /** A managed backend's authoritative approved pins. Locally, frontmatter selects the pins. */
  pins?: readonly HarnessMemoryPin[] | undefined;
  /**
   * `false` leaves the built-in `memory` skill out for this memory. A skill named `memory` in
   * `skills` replaces the built-in one.
   */
  skill?: false;
};

export type HarnessTurnMemory<TExtraBody = unknown> = {
  /** Resolve backend memories once before the host prepares each invocation of a turn. */
  forTurn(options: {
    session: { id: string };
    turnId: string;
    extraBody?: TExtraBody | undefined;
    abortSignal?: AbortSignal | undefined;
    /** Metadata selected by turnOptions or kept from the parked turn when continuing. */
    metadata?: HarnessTurnMetadata;
  }): Promise<readonly HarnessMemoryOptions<TExtraBody>[]> | readonly HarnessMemoryOptions<TExtraBody>[];
};

export type ResolvedHarnessMemoryConfig = {
  harnessDir: string;
  commit: "after-turn" | "manual" | "read-only";
  savePolicy?: NonNullable<HarnessMemoryOptions["savePolicy"]>;
  description?: string;
  instructions?: string;
  guide?: string;
  maxIndexBytes: number;
  maxPinned?: number;
  maxPinnedBytes?: number;
  pins?: readonly HarnessMemoryPin[];
  /** Whether this memory points the model at the `memory` skill. */
  skill: boolean;
};

export type CreateHarnessOptions<TTools extends ToolSet = ToolSet, TExtraBody = unknown> = {
  /** Installed tools, canonical validators, fixed hook code and owner capability envelope. */
  executionRegistry?: import("./execution-snapshot.js").HarnessSnapshotRegistry;
  /** Owner-installed format 2 result shapers and reply filler, bound to executionRegistry. */
  codeHooks?: import("./reviewer-code-hooks.js").HarnessCodeHooks;
  host: HarnessHost<TExtraBody>;
  /**
   * The model every turn runs unless `turnOptions` or the call names another. Optional: where
   * the model comes from somewhere else, such as a LittleDB managed agent, whose runtime passes
   * the version's model on each call, the agent's code names none. A turn that ends up with no
   * model fails with "Little Harness model is required".
   */
  model?: LanguageModel;
  /** The reasoning level to inherit when a turn or hook supplies none. */
  reasoning?: HarnessReasoning | undefined;
  maxOutputTokens?: CallSettings["maxOutputTokens"];
  system?: string | ModelMessage | ModelMessage[];
  tools?: TTools;
  /**
   * Long-term memory: folders of files the model sees every turn and changes with its file tools,
   * plus a built-in `memory` skill on how to keep them. Pass several to give the agent layers,
   * such as company knowledge everyone shares and one memory per user; each needs its own
   * `harnessDir`.
   */
  memory?: HarnessMemoryOptions<TExtraBody> | HarnessTurnMemory<TExtraBody>
    | readonly (HarnessMemoryOptions<TExtraBody> | HarnessTurnMemory<TExtraBody>)[];
  mcp?: HarnessMcpConfig;
  /** Workflows exposed to the agent as callable tools (one named tool per workflow). */
  workflows?: readonly import("./workflows.js").HarnessWorkflow[];
  workflowBudgets?: Partial<HarnessWorkflowBudgets>;
  /** Offer general task controls. With bash and a ledger, shell-only controls are available by default. */
  taskTools?: boolean;
  /** Enable agent-authored triggers when the prepared turn supplies a session-bound store. */
  triggers?: boolean | import("./triggers/contract.js").TriggerOptions;
  /** Offer workflow inspection tools. Defaults to at least one configured workflow. */
  workflowTools?: boolean;
  /** Enable model-authored one-shot plans. Inject via little-workflow's `dynamicWorkflows()`. */
  dynamicWorkflows?: import("./dynamic-workflows/types.js").DynamicWorkflowsConfig;
  /** Named agents installed for the developer tool context. */
  subAgents?: readonly import("./sub-agents/contract.js").NamedAgent[];
  /** Installed concrete model handles indexed by role. */
  models?: import("./sub-agents/definitions.js").AgentModels;
  /** Optional neutral Agent Group launcher; no agent tools are injected when absent. */
  agentGroups?: HarnessAgentGroupsOptions;
  /** Optional durable environment milestone writer; injects `checkpoint`. */
  checkpoints?: import("./checkpoints/types.js").HarnessCheckpointsOptions;
  /**
   * Lets the agent ask a person a question without waiting on the answer: adds the `ask_person`
   * tool, and `ask` to every tool's execution context. Needs a host with durable services, such as
   * `localHost`. Answers come in through `answerInputRequest`; `resumeParked` continues a turn that
   * paused for one.
   */
  humanInput?: boolean | import("./human-input/types.js").HumanInputOptions;
  skills?: SkillInput[];
  skillMaxRisk?: SkillRiskLevel;
  skillOidcToken?: SkillOidcToken;
  inputTypes?: Record<string, HarnessInputType<any, any, TExtraBody>>;
  persistentDirs?: PersistentDir<TExtraBody>[];
  chat?: HarnessChatOptions<TExtraBody>;
  runtime?: HarnessRuntimeOptions;
  contextPolicy?: false | import("./context-policy/types.js").ContextPolicy;
  /** Run a background progress check during a long inline turn. Off by default. */
  progressCheck?: import("./execution/progress-check-options.js").HarnessProgressCheck;
  /** A concrete model handle for local context summaries. */
  contextSummaryModel?: LanguageModel;
  toolResultSpooling?: HarnessToolResultSpoolingOptions;
  /**
   * Anthropic prompt caching on the agent's model calls: the tools and system prompt are cached
   * for the next session, and each step reads what the step before it sent. Default true. Uses 2
   * of Anthropic's 4 cache points; on Amazon Bedrock only the system prompt's is sent. Providers
   * that do not read `providerOptions.anthropic` ignore it. Set false to send no cache points.
   */
  promptCaching?: boolean;
  trace?: HarnessTraceOptions;
  /**
   * Which files the model takes inside a tool's result, for a tool that returns `toolContent`:
   * `["image", "pdf"]`, `["image"]`, `[]`, or a function of the turn's model. Without it the
   * harness knows Anthropic Messages, OpenAI Responses (images and PDFs) and DeepSeek (images).
   * Set it for any other provider. A host's own setting wins.
   */
  toolFileInput?: import("./tool-content.js").ToolFileInput;
  /**
   * Step, cost and time limits for every turn, unless a call or `turnOptions` passes its own.
   * See {@link import("./execution/turn-limits.js").HarnessTurnLimits}.
   */
  turnLimits?: import("./execution/turn-limits.js").HarnessTurnLimits;
  /**
   * Per-turn options: a hook that returns the model, system prompt and other per-run options for
   * each turn, decided from its session. See {@link HarnessTurnOptions}.
   */
  turnOptions?: HarnessTurnOptions<TExtraBody>;
  /**
   * The session log: the append-only durable event log that is the run's source of truth
   * (e.g. remoteSessionLog). Runs re-invoked with the same runId replay from it.
   */
  sessionLog?: HarnessSessionLog;
  onTraceError?: (error: unknown, event: TraceHarnessEventInput) => Promise<void> | void;
  onEvent?: HarnessEventHandler;
  onPersistenceError?: (error: PersistenceError) => void | Promise<void>;
};

export type ResolvedHarnessConfig<TTools extends ToolSet = ToolSet, TExtraBody = unknown> =
  Required<Pick<CreateHarnessOptions<TTools, TExtraBody>, "host">> &
    Pick<CreateHarnessOptions<TTools, TExtraBody>, "model"> &
    Omit<
      CreateHarnessOptions<TTools, TExtraBody>,
      "host" | "model" | "memory" | "workflowBudgets" | "dynamicWorkflows" | "agentGroups" | "subAgents" | "models" | "checkpoints" | "humanInput" | "triggers"
    > & {
      tools: TTools;
      skills: SkillInput[];
      persistentDirs: PersistentDir<TExtraBody>[];
      memory: ResolvedHarnessMemoryConfig[];
      turnMemory?: readonly HarnessTurnMemory<TExtraBody>[];
      trace: ResolvedHarnessTraceOptions;
      workflowBudgets: HarnessWorkflowBudgets;
      /** An authored workflow ceiling, before the standalone default is filled in. */
      authoredWorkflowStepLimit?: number;
      triggers?: Readonly<{ approval: "auto" | "ask" }>;
      dynamicWorkflows?: import("./dynamic-workflows/config.js").ResolvedDynamicWorkflows;
      agentGroups?: ResolvedHarnessAgentGroups;
      subAgents?: ReadonlyMap<string, import("./sub-agents/contract.js").NamedAgent>;
      models?: ReadonlyMap<string, import("./sub-agents/definitions.js").AgentModelBinding>;
      checkpoints?: import("./checkpoints/types.js").ResolvedHarnessCheckpoints;
      humanInput?: import("./human-input/types.js").HumanInputOptions;
    };

export type Harness<TTools extends ToolSet = ToolSet, TExtraBody = unknown> = {
  sessions: HarnessSessionManager<TExtraBody>;
  config: ResolvedHarnessConfig<TTools, TExtraBody>;
  prepareContext: (options: Omit<import("./execution/generate-harness.js").PrepareContextOptions<unknown, TExtraBody>, "harness">) =>
    Promise<import("./context-policy/types.js").ContextPreparationResult>;
};

/**
 * The orchestration port, in managed-agents terms: the durable ledgers (tasks,
 * continuations, wakeups, workflow queues, results) that let N stateless harness processes
 * coordinate.
 */
export type HarnessOrchestrationServices = {
  /** Optional; logical-turn limits fail closed when unavailable. */
  readonly agentJournal?: import("./sub-agents/journal.js").AgentJournal;
  readonly turnBudgets?: import("./execution/turn-budget.js").HarnessTurnBudgetLedger;
  /**
   * Optional. With it, a turn saves each finished step until it ends, and `continueTurn` goes on
   * with one that a restart cut off.
   */
  readonly turnJournal?: import("./execution/turn-journal.js").HarnessTurnJournal;
  readonly tasks: HarnessTaskLedger;
  readonly continuations: HarnessContinuationLedger;
  readonly wakeups: HarnessWakeupLedger;
  readonly asyncTaskQueue: HarnessAsyncTaskQueueLedger;
  readonly asyncLaunches: HarnessAsyncLaunchLedger;
  readonly workflowQueue: HarnessWorkflowQueueLedger;
  readonly workflowLaunches: HarnessWorkflowLaunchLedger;
  readonly preparedWorkflows: HarnessPreparedWorkflowStore;
  readonly preparedWorkflowRuns: HarnessPreparedWorkflowRunStore;
  readonly resumeQueue: HarnessResumeQueue;
  readonly results: HarnessResultStore;
  readonly resultGrants: HarnessResultGrantStore;
};

export type HarnessHost<TExtraBody = unknown> = {
  /** Adapter identifier ("local", "in-memory", "remote", …) — informational, never branched on. */
  kind: string;
  /** Trusted per-run soft step limit for verified explicit snapshots and legacy Format 1 streams. */
  snapshotSettingsStepLimit?: number;
  contextCompaction?: import("./context-policy/types.js").ContextCompactionHost;
  sessions: HarnessSessionManager<TExtraBody>;
  durable?: HarnessOrchestrationServices;
  /**
   * A fresh trusted billing scope for an exact installed model handle. The host
   * must await reserve with its worst-case customer debit before dispatch.
   * Return undefined for transports that cannot enforce this contract.
   */
  modelBilling?(model: object): {
    run<T>(reserve: (upperMicros: number) => Promise<string>, send: () => Promise<T>): Promise<T>;
    rejection(error: unknown): "refused" | { estimated: true; debitMicros: number; inputTokens: number; outputTokens: number } | undefined;
    confirmedDebit(): Promise<number>;
  } | undefined;
  /**
   * Run one reserved provider call in the host's transport scope. The optional
   * verifier must prove zero billable effect for this exact invocation. It sees
   * only an initial provider rejection, never an error after stream admission.
   * Return false to veto a refusal or undefined to defer to the owner hook.
   */
  withModelAttempt?<T>(
    attempt: { readonly occurrenceId: string; readonly provider: string; readonly modelId: string },
    invoke: (refusedBeforeEffect?: (error: unknown) => boolean | undefined) => Promise<T>,
  ): Promise<T>;
  /**
   * Absolute directory for data every session on this host shares, when the host has one.
   * `localHost` sets it to its `dataDir`; `little-harness start` keeps schedule state there.
   */
  dataDir?: string;
  /**
   * Per-session turn exclusivity. `rejectIfBusy` must reject with a concurrency error when the
   * session already has a running turn instead of queueing behind it.
   * `queueIfBusy` lets background request rebuilding queue on hosts configured to reject
   * concurrent user turns by default.
   */
  runExclusive<T>(
    session: HarnessSession,
    options: { turnId: string; rejectIfBusy?: boolean; queueIfBusy?: true },
    fn: () => Promise<T>,
  ): Promise<T>;
  prepareTurn(options: {
    session: HarnessSession;
    turnId: string;
    persistentDirs: PersistentDir<TExtraBody>[];
    extraBody?: TExtraBody | undefined;
  }): Promise<PreparedTurn<TExtraBody>>;
};

export type PreparedTurn<TExtraBody = unknown> = {
  /** Scoped by the host to this turn's verified owner and session. */
  triggerStore?: import("./triggers/contract.js").HarnessTriggerStore;
  /** Host-owned event publisher scoped to this turn's owner and cause. */
  emitTriggerEvent?: import("./triggers/contract.js").TriggerEventSink;
  /**
   * For hosts with a custom tool gate, live access requires a per-turn host decision.
   * Test and shadow hosts use "test", including replays that are deliberate test runs.
   */
  triggerMode?: "live" | "test";
  /** Host-selected recording for test turns that do not request a named case. */
  triggerTestSource?: Exclude<import("./triggers/contract.js").TriggerTestSource, { kind: "live" }>;
  files: FileWriter;
  trace: TraceRef;
  /**
   * Absolute directory for data every session on this host shares, such as the runs of the
   * workflows an agent defines (whose saved steps later sessions reuse). Optional for custom
   * hosts; without it that data is kept per session.
   */
  dataDir?: string;
  /** Filesystem backing dataDir on hosts without disk; passed unchanged to workflow runs. */
  dataFs?: IFileSystem;
  /**
   * Durable orchestration services scoped to this turn. Hosts with durable services surface
   * them here so turn execution never reaches back through the host object; when absent, the
   * loops fall back to `host.durable` for compatibility.
   */
  orchestration?: HarnessOrchestrationServices;
  /** Hosts without a resume consumer can offer turn-local shell controls or keep shell synchronous. */
  taskControlMode?: "in-turn" | "off" | undefined;
  /**
   * Where this turn keeps the files a tool returns with `toolContent`, for the model requests
   * that show them. Without it the model gets `[file not shown to the model: <type>]` in their
   * place. `localHost()` passes one over the session's files.
   */
  toolFiles?: import("./tool-content.js").ToolFileStore | undefined;
  /** Which files the turn's model takes in a tool's result. Wins over the harness's `toolFileInput`. */
  toolFileInput?: import("./tool-content.js").ToolFileInput | undefined;
  emit(event: Omit<HarnessEvent, "timestamp" | "sessionId">): Promise<HarnessEvent>;
  stageSkills(skills: ResolvedSkill[]): Promise<void>;
  loadPersistentDirs(options?: PersistentDirLoadEventOptions): Promise<void>;
  /**
   * The turn's edits in its writable directories that no store has yet, with those it was given as
   * `changes`. Undefined without a writable directory. A host without it can't keep them across a
   * restart, so a turn with such directories isn't saved for `continueTurn` there.
   */
  persistentDirChanges?(): Promise<import("./execution/turn-journal.js").UnsavedFolderChanges | undefined>;
  /** Relative file order supplied by this turn's load, if the backend provides one. */
  persistentDirIndex?(harnessDir: string): readonly string[] | undefined;
  /** Run an existing file tool and surface a managed pin refusal before returning to the model. */
  checkMemoryTool?(run: () => PromiseLike<unknown> | unknown): Promise<unknown>;
  /** Commit this turn's directories. Flush any sandbox writes into the turn's view before taking the diff. */
  commitPersistentDirs(options?: PersistentDirCommitOptions): Promise<PersistenceStatus>;
  /** Release the host's turn-scoped resources after sandbox disposal, on completion, failure or cancellation. */
  dispose?(): Promise<void> | void;
  createSandbox(options: {
    tools?: ToolSet;
    toolContext?: HarnessToolExecutionContext<TExtraBody>;
    runtimeToolReplay?: HarnessRuntimeToolReplay;
    runtime?: HarnessRuntimeOptions;
    mounts?: readonly HarnessRuntimeMount[];
    emit?: (event: HarnessEventInput) => Promise<HarnessEvent | void>;
    emitToolEvents?: boolean;
    traceOptions?: ResolvedHarnessTraceOptions;
    extraBody?: TExtraBody | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<HarnessSandbox>;
};

export type PersistentDirEventOptions = {
  emit?: (event: Omit<HarnessEvent, "timestamp" | "sessionId">) => Promise<HarnessEvent | void>;
};

export type PersistentDirLoadEventOptions = PersistentDirEventOptions & {
  /**
   * Edits an earlier run of this turn made and no store has yet. They go on top of what the
   * directories load now, and are committed with the turn's own.
   */
  changes?: import("./execution/turn-journal.js").UnsavedFolderChanges | undefined;
};

export type PersistentDirCommitOptions = PersistentDirEventOptions & {
  mode?: "automatic" | "manual";
};

export type HarnessSandboxSystemHintsOptions = {
  activeTools?: readonly string[] | undefined;
};

/**
 * The sandbox a turn runs shell commands in (just-bash in-process, a subprocess, a remote
 * microVM, …). Hosts create one per turn through a {@link HarnessSandboxFactory}.
 */
export type HarnessSandbox = {
  systemHints(options?: HarnessSandboxSystemHintsOptions): string[];
  shellTool(tasks?: import("./runtime/shell-tasks.js").ShellTaskScope): Tool;
  /** Releases environment resources (child processes, remote sandboxes). Loops call it when the turn ends. */
  dispose?(): Promise<void>;
  /**
   * What this sandbox used during the turn so far, for cost accounting (LittleDB records it per
   * turn). Optional: an in-process sandbox has nothing billable to report. Read after the last
   * command and again after `dispose`, so it must stay callable once disposed.
   */
  usage?(): HarnessSandboxUsage | undefined;
  /**
   * Which execution tiers the turn's commands ran on. The harness's own sandboxes report it
   * (just-bash is Tier 0; `tieredSandbox` reports the switch); a custom sandbox may leave it
   * out, and is then taken for a real execution environment. Read with `usage()`, after `dispose`.
   */
  tiering?(): HarnessSandboxTiering | undefined;
};

/**
 * An execution tier: Tier 0 is the emulated shell over the session folder (just-bash);
 * `next-tier` is a real execution environment (a sandbox, a container, a microVM).
 */
export type HarnessExecutionTier = "tier-0" | "next-tier";

/**
 * Which tiers ran what in one turn. `tier` is the highest tier the turn reached, and
 * `commands` counts executions per tier: a command retried on the next tier after a Tier-0
 * emulation gap counts once on each.
 */
export type HarnessSandboxTiering = {
  readonly tier: HarnessExecutionTier;
  readonly commands: {
    readonly tier0: number;
    readonly nextTier: number;
    /** Commands policy refused; they ran on no tier. */
    readonly denied: number;
  };
  /** Tier switches in the turn: at most one, since escalation is sticky. */
  readonly escalations: number;
};

/**
 * What a turn's shell sandbox used, as the `harness.runtime.usage` event records it: the
 * tiering plus the sandbox's own usage. `sandbox` comes from `usage()` of the sandbox that
 * served the highest tier; a sandbox that reports none is measured from command durations and
 * named `"unknown"`.
 */
export type HarnessRuntimeUsage = HarnessSandboxTiering & {
  readonly sandbox: HarnessSandboxUsage;
};

/**
 * Infrastructure a sandbox used in one turn. Active time is the time commands were running;
 * awake time is what the vendor bills as provisioned (it includes the idle tail before sleep).
 * LittleDB prices managed compute on active use, so `activeMs` is the number that matters;
 * the rest is there to check the margin against the vendor bill.
 */
export type HarnessSandboxUsage = {
  /** Where the commands ran, such as "cloudflare-sandbox", "little-compute" or "just-bash". */
  readonly provider: string;
  /** The vendor's instance type, such as "standard-1". */
  readonly instanceType?: string | undefined;
  readonly vcpu?: number | undefined;
  readonly memoryGiB?: number | undefined;
  readonly diskGB?: number | undefined;
  /** Milliseconds commands were running on this sandbox. */
  readonly activeMs: number;
  /** Milliseconds the vendor billed the instance as awake, when known. */
  readonly awakeMs?: number | undefined;
  /** The provider's own estimate of the vendor bill at list price, when it knows the rates. */
  readonly costUsd?: number | undefined;
};

/**
 * Everything an execution-environment factory receives: the workspace to expose, the tools
 * reachable through the runtime tool bridge (with the context they execute under), replay
 * wiring, and event/trace sinks. Notably NOT a session object — factories see references,
 * never host internals, so an implementation may run in-process, in a child process, or
 * remotely.
 */
export type CreateSandboxOptions<TExtraBody = unknown> = {
  workspace: HarnessWorkspaceSpec;
  files: FileWriter;
  tools?: ToolSet;
  toolContext?: HarnessToolExecutionContext<TExtraBody>;
  runtimeToolReplay?: HarnessRuntimeToolReplay;
  runtime?: HarnessRuntimeOptions;
  mounts?: readonly HarnessRuntimeMount[];
  emit?: (event: HarnessEventInput) => Promise<HarnessEvent | void>;
  emitToolEvents?: boolean;
  traceOptions?: ResolvedHarnessTraceOptions;
  extraBody?: TExtraBody;
  abortSignal?: AbortSignal;
};

/**
 * The sandbox port: hosts call the configured factory once per turn that needs a runtime.
 * `justBashSandbox()` (in-process just-bash) is the default adapter.
 */
export type HarnessSandboxFactory<TExtraBody = unknown> = (
  options: CreateSandboxOptions<TExtraBody>,
) => Promise<HarnessSandbox>;

export type SkillRiskLevel = "NONE" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type SkillOidcToken =
  | string
  | undefined
  | (() => string | undefined | Promise<string | undefined>);

export type SkillGitAuth = {
  type: "bearer";
  token: string | undefined;
};

export type RemoteSkillOptions = {
  skills?: readonly string[];
  skillMaxRisk?: SkillRiskLevel;
  skillRisk?: Record<string, SkillRiskLevel>;
  auth?: SkillGitAuth;
};

export type RemoteSkillInput = {
  source: string;
} & RemoteSkillOptions;

export type LocalSkillInput = {
  path?: string;
  name?: string;
  description?: string;
  harnessDir?: string;
  files?: Record<string, string | Uint8Array>;
};

export type SkillInput = string | RemoteSkillInput | LocalSkillInput;

export type ResolvedRemoteSkillSource = {
  type: "remote-git";
  original: string;
  cloneUrl: string;
  provider: "github" | "gitlab" | "git";
  host?: string;
  ownerRepo?: string;
  ref?: string;
  subpath?: string;
  commitSha: string;
  selectedSkill: string;
  skillPath: string;
  contentHash: string;
};

export type ResolvedSkill = {
  name: string;
  description: string;
  harnessDir: string;
  files: Record<string, Uint8Array>;
  source?: ResolvedRemoteSkillSource;
};

export type PersistentDir<TExtraBody = unknown> = {
  /** Ask the host to pass the prepared turn's ID to load and store. */
  includeTurnId?: true;
  harnessDir: string;
  commit?: "after-turn" | "manual" | "read-only";
  /**
   * Whether this turn may change the folder, decided from the turn's `extraBody` when the turn
   * loads it. When it returns false the folder is mounted read-only for the turn, so a write fails
   * at once, and nothing is stored. Default: every turn may.
   */
  canWrite?: (options: { extraBody?: TExtraBody | undefined }) => boolean | Promise<boolean>;
  load?: (options: PersistentDirLoadOptions<TExtraBody>) => Promise<PersistentDirLoadResult> | PersistentDirLoadResult;
  checkPins?: HarnessMemoryBackend<TExtraBody>["checkPins"];
  store?: (options: PersistentDirStoreOptions<TExtraBody>) => Promise<void> | void;
  list?: (options: PersistentDirListOptions<TExtraBody>) => Promise<PersistentDirEntry[]> | PersistentDirEntry[];
  read?: (options: PersistentDirReadOptions<TExtraBody>) => Promise<FileContent> | FileContent;
  write?: (options: PersistentDirWriteOptions<TExtraBody>) => Promise<void> | void;
  delete?: (options: PersistentDirDeleteOptions<TExtraBody>) => Promise<void> | void;
};

export interface PersistentDirLoadOptions<TExtraBody = unknown> {
  extraBody?: TExtraBody | undefined;
  session: HarnessSession;
  /** The ID passed to the host's prepareTurn, for resources scoped to one turn. */
  turnId?: string | undefined;
  sessionHostPaths?: unknown;
}

export type PersistentDirLoadResult =
  | Record<string, FileContent>
  | {
      files: Record<string, FileContent>;
      cursor?: unknown;
      /** Relative paths in memory note order. Unlisted paths follow in path order. */
      index?: readonly string[];
    };

export type PersistentDirEntry = { path: string; kind: "file" | "directory" };

export type PersistentDirListOptions<TExtraBody = unknown> = {
  extraBody?: TExtraBody | undefined;
  session: HarnessSession;
  path: string;
};

export type PersistentDirReadOptions<TExtraBody = unknown> = PersistentDirListOptions<TExtraBody>;

export type PersistentDirWriteOptions<TExtraBody = unknown> = {
  extraBody?: TExtraBody | undefined;
  session: HarnessSession;
  path: string;
  content: Uint8Array;
};

export type PersistentDirDeleteOptions<TExtraBody = unknown> = {
  extraBody?: TExtraBody | undefined;
  session: HarnessSession;
  path: string;
};

export type FileChangeSet = {
  created: Record<string, Uint8Array>;
  updated: Record<string, Uint8Array>;
  deleted: string[];
};

export interface PersistentDirStoreOptions<TExtraBody = unknown> {
  extraBody?: TExtraBody | undefined;
  session: HarnessSession;
  /** The same turn ID passed to load. */
  turnId?: string | undefined;
  harnessDir: string;
  changes: FileChangeSet;
  snapshot: Record<string, Uint8Array>;
  cursor?: unknown;
  sessionHostPaths?: unknown;
}
