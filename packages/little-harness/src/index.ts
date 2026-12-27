/**
 * `@little-stack/harness`: build and run an agent. Everything else has its own entry point:
 * `/sandbox` for writing a sandbox, `/host` for writing or tuning a host, `/events` for the event
 * contract, `/remote-session` for session logs, `/agents` for the experimental Agent Group port,
 * `/connectors` for chat connectors, and `/internals` for what Little Workflow and Little Compute
 * build on. `src/index.test.ts` pins this list.
 */
import { asTool as createSubAgentTool } from "./sub-agents/definitions.js";
import { withEffect } from "./tool-effects.js";

// The AI SDK types this package's public API is written in, so a consumer can name them
// without a direct `ai` import (`ai` is a peer dependency either way).
export type { LanguageModel, ModelMessage, UIMessage } from "ai";
// Agent Groups: only the `agentGroups` option type lives on the root. The launcher port, protocol
// types, errors and ledger projections are on the experimental `@little-stack/harness/agents`.
export type { HarnessAgentGroupsOptions } from "./agents/types.js";
export type {
  HarnessCheckpointKind,
  HarnessCheckpointRequest,
  HarnessCheckpointResult,
  HarnessCheckpointsOptions,
  HarnessCheckpointTier,
  HarnessCheckpointWriter,
} from "./checkpoints/types.js";
// Workflow and plan steps get the same tool once per session and input.
export { once, type OnceOptions } from "./runtime/step-tools.js";
export { repeatable, toolEffect, withEffect, withMock, type ToolEffect, type ToolMock, type ToolMockContext } from "./tool-effects.js";
// A tool returns text and files to the model. A host's store for them is on /host.
export {
  toolContent,
  type HarnessToolContent,
  type StoredToolContent,
  type StoredToolFile,
  type ToolContentPart,
  type ToolFileInput,
  type ToolFileKind,
  type ToolFileNotShown,
} from "./tool-content.js";
export { safeToolGate, type SafeToolGateOptions, type ToolGate, type ToolGateCall, type ToolGateDecision, type ToolGateOrigin } from "./tool-gate.js";
export {
  harnessToolContext,
  tryHarnessToolContext,
  type HarnessToolCallContext,
} from "./connectors/tool-context.js";
export { defineAgent, type AgentToolOptions, type AgentModels, type AgentModelBinding } from "./sub-agents/definitions.js";

/** Register the agent in subAgents and add the returned tool under an explicit tool name. */
export function asTool(...args: Parameters<typeof createSubAgentTool>): ReturnType<typeof createSubAgentTool> {
  return withEffect(createSubAgentTool(...args), "write");
}

export { createHarness } from "./create-harness.js";
export { CodeFlowError, runPinnedCodeFlow } from "./code-flow/run.js";
export { createInlineCodeFlowChildRunner, type CodeFlowResultStore } from "./code-flow/child.js";
export type {
  CodeFlowCaller, CodeFlowChildBinding, CodeFlowFallback, CodeFlowGrant, CodeFlowModelRequest, CodeFlowPolicy,
  CodeFlowResultAuthority, CodeFlowScope, CodeFlowTrace, CodeFlowTurn, CodeFlowUse, CodeFlowValue,
  PinnedCodeFlow, QualifiedCodeFlowChildRunner,
} from "./code-flow/types.js";

export { CustomReasoningUnsupportedError, withCustomReasoning, type HarnessReasoning } from "./reasoning.js";
export type {
  AgentWorkflowBindings,
  AgentWorkflowBuildRecord,
  AgentWorkflowBuildResult,
  AgentWorkflowDefinedResult,
  AgentWorkflowDefinition,
  AgentWorkflowOffer,
  AgentWorkflowRecord,
  AgentWorkflowRegistry,
  AgentWorkflowRegistryContext,
  DynamicAllowedCapabilities,
  DynamicCompileResult,
  DynamicPlanSubmission,
  DynamicReferencedCapabilities,
  DynamicWorkflowFactory,
  DynamicWorkflowLimits,
  DynamicWorkflowsConfig,
} from "./dynamic-workflows/types.js";
export {
  HarnessConcurrencyError,
  HarnessInputError,
  HarnessParamsRefreshUnavailableError,
  HarnessPathError,
  HarnessPersistenceError,
  HarnessTerminalStageError,
  HarnessTurnNotContinuableError,
  LittleHarnessError,
  type HarnessTerminalStage,
  type HarnessTurnNotContinuableReason,
} from "./errors.js";
// Turns that a restart cut off: list them, go on with one (`continueTurn`) or drop it.
export { discardTurn, unfinishedTurns } from "./execution/continue-turn.js";
export type { HarnessTurnRef } from "./execution/turn-journal.js";
export { generateHarness, type GenerateHarnessOptions } from "./execution/generate-harness.js";
export type { HarnessInbox } from "./execution/inbox.js";
export {
  HarnessTurnLimitError,
  type HarnessTurnLimitReason,
  type HarnessTurnLimits,
} from "./execution/turn-limits.js";
export {
  resumeParked,
  type ResumedTurn,
  type ResumeParkedOptions,
  type ResumeParkedResult,
} from "./execution/resume-parked.js";
// Questions for a person: the agent asks with `ask_person`, your app answers.
export {
  answerInputRequest,
  listInputRequests,
  type HumanInputRequestState,
} from "./human-input/answers.js";
export type * from "./human-input/types.js";
export type {
  HarnessCompletedResult,
  HarnessParkedPending,
  HarnessParkedResult,
  HarnessTurnResult,
  StreamHarnessCompletedResult,
  StreamHarnessTurnFinished,
} from "./execution/result.js";
export {
  streamHarness,
  type StreamHarnessOptions,
  type StreamHarnessResult,
} from "./execution/stream-harness.js";
export { inputType } from "./input-types/input-type.js";
export { localHost, type LocalHostOptions } from "./local-host/local-host.js";
export { virtualHost, type VirtualHostOptions } from "./virtual-host/virtual-host.js";
export {
  customDir,
  localDir,
  projectDir,
  type LocalDirOptions,
  type LocalDirSource,
  type ProjectDirRef,
} from "./local-host/local-dir.js";
export { memory } from "./memory/memory.js";
export type {
  HarnessMcpAuthConfig,
  HarnessMcpAuthRequest,
  HarnessMcpAuthResolver,
  HarnessMcpAuthResult,
  HarnessMcpClient,
  HarnessMcpClientOptions,
  HarnessMcpConfig,
  HarnessMcpCreateClient,
  HarnessMcpDiscoveredTool,
  HarnessMcpGatewayConfig,
  HarnessMcpGuideConfig,
  HarnessMcpServerConfig,
  HarnessMcpToolPolicy,
  HarnessMcpToolSchema,
  HarnessMcpToolSchemas,
  HarnessMcpTransportConfig,
} from "./mcp.js";
export { justBashSandbox } from "./runtime/just-bash-runtime.js";
export {
  tieredSandbox,
  type SandboxTier,
  type TieredSandboxOptions,
} from "./runtime/tiered-runtime.js";
export {
  subprocessSandbox,
  type SubprocessSandboxOptions,
} from "./sandbox/subprocess/subprocess-sandbox.js";
// Runs of the agent on a timer, from `schedules/<id>.ts`; `little-harness dev` and `start` run them.
export {
  defineSchedule,
  type HarnessSchedule,
  type HarnessScheduleOptions,
} from "./schedules/schedule.js";
export { defineTrigger, every, cron, at, on, script, type HarnessTriggerDefinition, type HarnessTriggerOptions } from "./triggers/definition.js";
export type {
  HarnessTriggerStore,
  RemoveTriggerResult,
  SetTriggerResult,
  TriggerCheck,
  TriggerCheckContext,
  TriggerCheckResult,
  TriggerEvent,
  TriggerManifestEntry,
  TriggerRunRecord,
  TriggerScript,
  TriggerSpec,
  TriggerThen,
  TriggerToolError,
  TriggerWakeContext,
  TriggerWhen,
} from "./triggers/contract.js";
export { skill } from "./skills/skill.js";
export type {
  HarnessOutcomeError,
  HarnessOutcomeEvent,
  HarnessOutcomeInput,
  HarnessOutcomeResult,
  HarnessOutcomeSink,
  HarnessOutcomeStatus,
} from "./outcomes/types.js";
export {
  createHarnessOutcomeReporter,
  reportHarnessOutcome,
  type HarnessOutcomeReporter,
  type HarnessOutcomeReporterOptions,
  type HarnessOutcomeTarget,
  type ReportHarnessOutcomeOptions,
} from "./outcomes/record.js";
export {
  aggregateOutcomes,
  foldOutcomeReports,
  type OutcomeAggregate,
  type OutcomeGroup,
  type OutcomeRate,
} from "./outcomes/aggregate.js";
export { aggregateLocalOutcomes, type OutcomeReport } from "./trace/inspect.js";
export type {
  HarnessTraceContentOptions,
  HarnessTraceFileDiffOptions,
  HarnessTraceOptions,
  HarnessTraceRedactionOptions,
  HarnessTraceSchemaVersion,
} from "./trace/types.js";
export type {
  ArtifactRef,
  CreateHarnessOptions,
  CreateSandboxOptions,
  FileChangeSet,
  FileContent,
  FileData,
  FileEntry,
  FileRef,
  FileWriter,
  GetOrCreateSessionOptions,
  Harness,
  HarnessActiveConnector,
  HarnessAgentOptions,
  HarnessAllowedUrl,
  HarnessAllowedUrlEntry,
  HarnessArtifactAccessor,
  HarnessChatOptions,
  HarnessEvent,
  HarnessEventContext,
  HarnessEventHandler,
  HarnessEventInput,
  HarnessExecutionTier,
  HarnessHost,
  PreparedTurn,
  HarnessHttpMethod,
  HarnessInputType,
  HarnessMemoryBackend,
  HarnessMemoryOptions,
  HarnessTurnMemory,
  HarnessMemorySource,
  HarnessNetworkPolicy,
  HarnessNetworkTransform,
  HarnessRuntimeMount,
  HarnessRuntimeOptions,
  HarnessRuntimeUsage,
  HarnessSandbox,
  HarnessSandboxFactory,
  HarnessSandboxSystemHintsOptions,
  HarnessSandboxTiering,
  HarnessSandboxUsage,
  HarnessSession,
  HarnessSessionStatus,
  HarnessParamsSupplier,
  HarnessToolExecutionContext,
  HarnessToolResultSpoolingOptions,
  HarnessTrigger,
  HarnessTurnContext,
  HarnessTurnMetadata,
  HarnessTurnOptions,
  HarnessTurnOverrides,
  HarnessTurnStart,
  HarnessWarning,
  HarnessWorkflowBudgets,
  HarnessWorkspaceMount,
  HarnessWorkspaceSpec,
  InputFile,
  JsonObject,
  ListFilesOptions,
  LocalSkillInput,
  PersistenceError,
  PersistenceStatus,
  PersistentDir,
  PersistentDirCommitOptions,
  PersistentDirCommitResult,
  PersistentDirDeleteOptions,
  PersistentDirEntry,
  PersistentDirEventOptions,
  PersistentDirListOptions,
  PersistentDirLoadOptions,
  PersistentDirLoadResult,
  PersistentDirReadOptions,
  PersistentDirStoreOptions,
  PersistentDirWriteOptions,
  ReadFileOptions,
  RemoteSkillInput,
  RemoteSkillOptions,
  RemoveFileOptions,
  SessionConnectorEndpoint,
  SkillGitAuth,
  SkillInput,
  SkillOidcToken,
  SkillRiskLevel,
  StagedFile,
  StageMessageOptions,
  StageMessageResult,
  TraceRef,
  WriteFileOptions,
} from "./types.js";
export type {
  HarnessCancelledWorkflowExecution,
  HarnessChildCapabilities,
  HarnessCompletedWorkflowExecution,
  HarnessFailedWorkflowExecution,
  HarnessFailureCauseCode,
  HarnessPreparedWorkflow,
  HarnessRunningWorkflowExecution,
  HarnessWorkflow,
  HarnessWorkflowCapabilityPolicy,
  HarnessWorkflowDefinitionIdentity,
  HarnessWorkflowExecution,
  HarnessWorkflowInheritancePolicy,
  HarnessWorkflowInputSchema,
  HarnessWorkflowMountDeclaration,
  HarnessWorkflowPrepareContext,
  HarnessWorkflowRunContext,
  HarnessWorkflowSkillPolicy,
  HarnessWorkflowToolStepObservation,
} from "./workflows.js";
export {
  loadHarness,
  loadWorkspace,
  type LoadHarnessOptions,
  type WorkspaceAgent,
} from "./workspace/load-harness.js";
export { createHarnessSnapshotRegistry } from "./execution-snapshot.js";
export type { CodeToolFailure, CodeToolInstallation, CodeToolScope, CodeToolSnapshot, ManagedCodeToolAuthority } from "./execution-snapshot.js";
export type {
  CodeBundle,
  CodeEntryPoint,
  CodeFallbackDecision,
  CodeFlow,
  CodeInvocationBroker,
  CodeInvocationInputs,
  CodeInvocationOperation,
  CodeInvocationTiming,
  HarnessCodeBlock,
  LegacyHarnessCodeBlock,
  LegacyHarnessCodeExecutionSnapshot,
  LegacyHarnessCodeVersionContent,
  LegacyHarnessCodeVersionRequest,
  CodeIO,
  LegacyCodeIO,
  CodeModuleExport,
  CodeRunFailure,
  CodeRunLimits,
  CodeRunner,
  CodeRunnerResult,
  CodeSchema,
  CodeSnapshotPins,
  CodeToolCallResult,
  CodeToolDefinition,
  HarnessCodeExecutionSnapshot,
  HarnessCodeVersionContent,
  HarnessCodeVersionRequest,
} from "./reviewer-code-contract.js";
export type {
  ReviewerCodeAgentAuthority, ReviewerCodeAgentOperation, ReviewerCodeDispatchAbsence, ReviewerCodeDispatchClaim,
  ReviewerCodeToolIO, ReviewerCodeFormat3Installation,
  ReviewerCodeInvocation, ReviewerCodeSettlement,
} from "./execution/code-agent-broker.js";
export type {
  ReviewerCodeInvocationBinding, ReviewerCodeInvocationStore, ReviewerCodeOperationBinding,
} from "./execution/code-invocation-store.js";
export type { HarnessExecutionSnapshot, HarnessSnapshotRegistry, SnapshotContent, SnapshotContext, SnapshotDigest, SnapshotEvent, SnapshotHookDefinition, SnapshotToolDefinition } from "./execution-snapshot.js";
export type {
  AgentCallSite,
  AgentEffort,
  AgentGenerateRequest,
  AgentModelChoice,
  AgentModelInfo,
  AgentOutputSpec,
  AgentRunner,
  AgentRunnerIO,
  AgentRunRequest,
  AgentRunResult,
  Agents,
  AgentSpec,
  AgentUsage,
  NamedAgent,
  ResolvedAgentRun,
} from "./sub-agents/contract.js";

export { prepareContext, type PrepareContextOptions } from "./execution/generate-harness.js";
export type { ContextPreparationResult, ContextSummaryTrigger, ContextSourceGeneration, ContextSourceSnapshot, ContextSummarizer, ContextPolicy, ContextInputUsage, ContextLearnedLimit, ContextLearnedLimitKey, ContextModel, ContextCheckpoint, ContextAttempt, ContextCheckpointStore, ContextSummaryRequest, ContextSummaryUsage, ContextCompactionRuntime, ContextCompactionHost } from "./context-policy/types.js";

export type {
  SnapshotCapabilityContext,
  SnapshotCapabilityUse,
  SnapshotHumanInputInstallation,
  SnapshotManagedCapabilities,
  SnapshotMcpInstallation,
  SnapshotMcpOperation,
  SnapshotMemoryInstallation,
  SnapshotMemoryLayer,
  SnapshotMemoryView,
} from "./snapshot-capabilities.js";
export type { SnapshotAttachedMemoryInstallation } from "./memory/snapshot-attached-memory.js";

export { createHarnessCodeHooks, HarnessCodeHookError } from "./reviewer-code-hooks.js";
export type {
  CodeToolResultPolicy, HarnessCodeHooks, HarnessCodeHooksOptions, ManagedCodeHookAuthority, ManagedCodeHookRun,
  ManagedHarnessCodeHooksOptions,
} from "./reviewer-code-hooks.js";
export type { CodeHookHostIO } from "./execution/code-hook-host-phase.js";
export type {
  CodeHookInputs,
  CodeOutputFiller,
  CodeOutputSelection,
  CodeResultShaper,
  DeclaredOutput,
  DeclaredOutputKind,
  FilledCodeOutput,
} from "./reviewer-code-contract.js";
export type { HarnessProgressCheck, HarnessProgressCheckAgent } from "./execution/progress-check-options.js";
