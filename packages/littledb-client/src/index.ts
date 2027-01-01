// `@little-stack/littledb`: connect Little Harness and Little Workflow apps to LittleDB.
export { createLittleDB, littleDBFromEnv, scoreId, type LittleDB, type LittleDBOptions, type ConnectionCheckOptions, type ConnectionCheckResult, type ScoreOptions } from "./client.js";
export type { NetworkProblem } from "./network-diagnostics.js";
export { LittleDBError, apiBase } from "./http.js";
export type { BeginChatOptions, ChatPage, ChatReceipt, ChatSummary, ChatTurn, LittleDBChats, StoredChat } from "./chats/client.js";
export type { LittleDBErrorHandler, ExporterStats } from "./exporter.js";
export type { Spend, SpendQuery, SpendRow } from "./spend.js";
export type { CodeChange, Content, ContentSchema, Resolution, ResolveInput } from "./resolve.js";
export { declaredShapes, harnessOutputShape, normalizeShape, shapeHash } from "./output-shape.js";
export type {
  DefaultOverrides,
  ManagedHarness,
  ManagedHarnessOptions,
  ManagedSession,
  ManagedTurnLike,
  ManagedWorkflow,
  ManagedWorkflowOptions,
  ManagedWorkflowRun,
  ManagedWorkflowVersion,
  ModelSlots,
} from "./managed.js";
export { currentEvalContext, type EvalContext } from "./eval-context.js";
export {
  type AttachedMemoryLayer,
  type AttachedMemoryOption,
  type AttachedMemoryOptions,
  type AttachedMemoryResult,
  type LayersMemory,
  type LayersMemoryOptions,
  type LoadedMemory,
  type ManagedMemory,
  type ManagedMemoryIdentity,
  type MemoryHandlerOptions,
  type MemoryStoreFile,
  type MemoryStoreReceipt,
  type MemoryReview,
  type PersonMemory,
  type WorkflowMemory,
} from "./memory.js";
export type {
  Additions, Addition, AdditionBy, AdditionCreate, AdditionDetail, AdditionList, AdditionReceipt, AdditionUpdate, AdditionWho,
  AdditionSignIns, AdditionTry, AdditionWorkflow,
} from "./additions.js";
export type { MemoryGroups } from "./memory-groups.js";
export type { AdditionServerContent, AdditionServerPolicy, AdditionServerTest } from "./addition-server.js";
export type {
  MemoryCopyInfo, MemoryLayerInfo, MemoryManageOptions, MemoryManager, MemoryNote, PersonMemoryNotes,
} from "./memory-manage.js";
export type {
  MemoryForPersonOptions, PersonNotes, SaveResult, SharedLayer, SharedNote, SharedNoteSummary,
} from "./memory-person.js";
export {
  feedbackId,
  type FeedbackAnswer,
  type FeedbackAnchor,
  type FeedbackHandlerOptions,
  type FeedbackInput,
  type FeedbackReference,
  type FeedbackResult,
  type FeedbackRetracted,
  type FeedbackSelection,
  type FeedbackTarget,
  type FeedbackUser,
  type RetractFeedbackOptions,
  type UserActionOptions,
} from "./feedback.js";
export {
  checkOutcome,
  outcomeId,
  type OutcomeInput,
  type OutcomeReceipt,
  type OutcomeRetracted,
  type RetractOutcomeOptions,
} from "./outcome.js";
export {
  turnTraceId,
  type HarnessEventLike,
  type HarnessTracer,
  type HarnessTracerOptions,
} from "./harness/tracer.js";
export type { HarnessOutcomeEventLike, LittleDBOutcomeSink, OutcomeSinkOptions } from "./harness/outcome-sink.js";
export type {
  AgentWorkflowDefinitionLike,
  AgentWorkflowRecordLike,
  AgentWorkflowRegistryOptions,
  AgentWorkflowRunLike,
  LittleDBAgentWorkflowOffer,
  LittleDBAgentWorkflowRegistry,
  LittleDBWorkflowVersion,
} from "./harness/registry.js";
export { runTraceId, type TracingWorldOptions, type WorldLike } from "./workflow/tracing-world.js";
export type {
  AgentWorkflowEvalRun,
  AgentWorkflowEvalWorkerOptions,
  WorkflowEvalGrade,
  WorkflowEvalRun,
  WorkflowEvalWorkerOptions,
} from "./workflow/eval-worker.js";
export type { EvalResult, EvalRun, EvalSubject, EvalWorker, EvalWorkerOptions, EvalWorkerSummary } from "./worker.js";
export type {
  AISDKAgent, AISDKEvalWorkerOptions, AISDKOptions, AISDKTelemetry, AISDKTurn, AISDKTurnOptions,
} from "./ai-sdk.js";
export { caseMessages, type CaseMessage } from "./case.js";
export { hashUserId, toLittleDBUsage } from "./util.js";
export type {
  Caller,
  ClaimedPin,
  CodeState,
  CompleteRun,
  DeclaredShapes,
  Environment,
  FeedbackRequest,
  IngestBatch,
  OutcomeRequest,
  OutputShape,
  ResolveMode,
  ResolvedSummaryModel,
  ScoreInput,
  ScoreSource,
  ShapeHash,
  ShapeKey,
  ShapeSides,
  SpanInput,
  SpanShapeAttributes,
  SubjectKind,
  TraceInput,
  Trigger,
  Usage,
  WorkflowOrigin,
} from "./contract.js";

export { redactStrings, RedactionError, type Redact, type RedactItem, type RedactStringContext, type RedactionReason } from "./redact.js";

export type { HostedWorkflowApproval, HostedWorkflowOutputs, HostedWorkflowOutput, HostedWorkflowRun, HostedWorkflowRunOptions, LittleDBWorkflows } from "./workflow/hosted-client.js";
