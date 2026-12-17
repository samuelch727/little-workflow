import type { ModelMessage } from "ai";

/** An absent or false policy disables context compaction. */
export type ContextPolicy = {
  compressAt?: number | `${number}%`;
  prepareAt?: number | `${number}%` | false;
  keepRecentTokens?: number;
  summaries?: boolean;
  summaryModel?: string;
  summaryInstructions?: string;
  maxSummaryCostUsdPerChat?: number;
};
export type ContextSummaryTrigger = "in-turn" | "blocking" | "between-turns";
export type ContextSourceGeneration = string | number;
export type ContextSourceSnapshot = {
  generation: ContextSourceGeneration;
  messages: readonly ModelMessage[];
  system?: unknown;
  tools?: unknown;
};
export type ContextPreparationResult = {
  prepared: boolean;
  reason?: string;
  beforeTokens: number;
  pointTokens: number | null;
  attemptId?: string;
};
export type ContextModel = {
  providerId: string;
  modelId: string;
  contextWindow?: { tokens: number; source: string };
  maxOutputTokens?: number | null;
  paidBy?: "key" | "credits";
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
};
/** Last measured provider input paired with this estimator's bytes of the same request.
 * Counts/hashes only; never a prompt, aggregate session usage, or a token estimate.
 */
export type ContextInputUsage = {
  version: 1;
  sessionId: string;
  modelId: string;
  providerId: string;
  requestId: string;
  requestHash: string;
  requestBytes: number;
  inputTokens: number;
};
export type ContextCheckpoint = {
  version: 1;
  id: string;
  sessionId: string;
  sourceRevision: string;
  policyHash: string;
  modelId: string;
  providerId: string;
  /** Full projected request for blocking checkpoints. Prepared checkpoints keep only the verified projected prefix. */
  messages: ModelMessage[];
  beforeTokens: number;
  afterTokens: number;
  estimator: "utf8-bytes-v1" | "bytes-per-token-v2" | "last-input-ratio-v1";
  beforeBytes?: number;
  afterBytes?: number;
  calibration?: ContextInputUsage;
  prefix?: { messageCount: number; sourceHash: string; projectedMessages: ModelMessage[]; retainedUserIndex?: number };
  summary?: string;
  prepared?: true;
  summaryModelId?: string;
  summaryProviderId?: string;
  trigger?: ContextSummaryTrigger;
  attemptId: string;
};
export type ContextAttempt = {
  purpose: "context-compaction";
  id: string;
  sessionId: string;
  sourceRevision: string;
  policyHash: string;
  runId?: string;
  summaryAttempt?: boolean;
  summaryRole?: "summary" | "agent";
  summaryModelId?: string;
  summaryProviderId?: string;
  trigger?: ContextSummaryTrigger;
  reservedUsd: number;
  status: "reserved" | "committed" | "failed";
  actualUsd?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  reason?: string;
};
export type ContextLearnedLimitKey = { sessionId: string; modelId: string; providerId: string };
export type ContextLearnedLimit = ContextLearnedLimitKey & { tokens: number };
export type ContextSummaryUsage = { usd: number | null; inputTokens: number; outputTokens: number };

/** Implementations atomically serialize claim/commit against the current source revision.
 * Summary admission allows one attempt per session, run, trigger and summary role. Missing
 * trigger and role on legacy attempts mean "blocking" and "agent". Duplicate attempts never
 * permit another provider call and unknown costs remain reserved.
 * Stores that support preparation expose list and generation. Generation changes with the
 * canonical conversation and returns undefined for an erased session. A prepared checkpoint
 * must have a prefix and commit only if options.verifiedGeneration is still current for its
 * session, in the same transaction as the write. Deleted sessions refuse all commits.
 */
export type ContextCheckpointStore = {
  readonly durable: boolean;
  readonly supportsTurnAdmission?: boolean;
  lastInputUsage?: (sessionId: string) => Promise<ContextInputUsage | undefined>;
  recordInputUsage?: (usage: ContextInputUsage) => Promise<void>;
  learnedLimit?: (key: ContextLearnedLimitKey) => Promise<number | undefined>;
  recordLearnedLimit?: (limit: ContextLearnedLimit) => Promise<void>;
  list?: () => Promise<readonly ContextCheckpoint[]>;
  generation?: (sessionId: string) => Promise<ContextSourceGeneration | undefined>;
  load(id: string): Promise<ContextCheckpoint | undefined>;
  claim(attempt: ContextAttempt, sessionCapUsd: number): Promise<boolean>;
  commit(checkpoint: ContextCheckpoint, actual?: ContextSummaryUsage, options?: {
    verifiedGeneration: ContextSourceGeneration;
  }): Promise<boolean>;
  fail(id: string, reason: string, actual?: ContextSummaryUsage): Promise<void>;
};
export type ContextSummaryRequest = {
  purpose: "context-compaction";
  attemptId: string;
  modelId: string;
  providerId: string;
  system: string;
  prompt: string;
  reminder?: true;
  trigger?: ContextSummaryTrigger;
  maxOutputTokens: number;
  reservedUsd: number;
  signal?: AbortSignal;
};
export type ContextSummarizer = (request: ContextSummaryRequest) => Promise<
  { text: string; inputTokens: number; outputTokens: number; costUsd?: number } |
  /** Admission refused before a provider call (for example, missing credits). */
  { skipped: "trim-only" }
>;
/** Trusted host adapter, never a public custom summarizer field or provider fallback. */
export type ContextCompactionRuntime = {
  runId?: string;
  store: ContextCheckpointStore;
  model: ContextModel;
  /** The SDK's caller-supplied model may summarize with an ephemeral, unpriced store. */
  localSummary?: true;
  /** Respect the caller's signal and stop a stalled call after five minutes without bytes. */
  summarize?: ContextSummarizer;
  /** Separately admitted summary model, with the same stream inactivity rule. */
  summary?: { model: ContextModel; summarize: ContextSummarizer };
  /** Register preparation so the host can keep it alive after a turn. */
  background?: (work: Promise<ContextPreparationResult>) => void;
  /** The host can vouch for newer generations written by this same turn's suffix saves.
   * Return undefined after an unrelated edit, erasure, or loss of ownership.
   */
  inTurnGeneration?: () => ContextSourceGeneration | undefined;
  /** Optional authoritative in-turn snapshot, read together with its generation. */
  readSource?: () => Promise<ContextSourceSnapshot | undefined>;
  onAttempt?: (attempt: ContextAttempt) => Promise<void>;
};
export type ContextCompactionHost = {
  forSession(input: { sessionId: string; runId: string; modelId: string; providerId: string; maxOutputTokens?: number }): Promise<ContextCompactionRuntime>;
};
