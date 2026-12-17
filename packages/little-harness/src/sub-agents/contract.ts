import type { LanguageModel } from "ai";
import type { SnapshotDigest } from "../execution-snapshot.js";
import type { Json } from "../harness-contract-v1/harness.js";
import type { HarnessReasoning } from "../reasoning.js";
import type { CodeSchema, CodeToolCallResult } from "../reviewer-code-contract.js";

/** An installed model ID, a role in the host's model map, or the caller's model. */
export type AgentModelChoice = "inherit" | (string & {});
export type AgentEffort = HarnessReasoning;

type OutputMetadata = { name?: string; description?: string };

export type AgentOutputSpec =
  | ({ mode: "text" } & OutputMetadata)
  | ({ mode: "object" | "array"; schema: CodeSchema | boolean } & OutputMetadata)
  | ({ mode: "json"; schema?: CodeSchema | boolean } & OutputMetadata)
  | ({ mode: "choice"; values: readonly [string, ...string[]] } & OutputMetadata);

export type AgentSpec = {
  instructions: string;
  description?: string;
  /** Omission or an empty list grants no tools. */
  tools?: readonly string[];
  model?: AgentModelChoice;
  effort?: AgentEffort;
  output?: AgentOutputSpec;
  /** A depth-one agent cannot start another agent. */
  spawns?: readonly string[];
};

export type NamedAgent = Readonly<AgentSpec & { name: string }>;

export type AgentRunRequest = {
  agent: string | NamedAgent | AgentSpec;
  prompt: Json;
  model?: AgentModelChoice;
  effort?: AgentEffort;
  output?: AgentOutputSpec;
  /** Narrows the agent's declared tools for this call. */
  tools?: readonly string[];
  /** An optional dollar ceiling within the parent turn's allowance. */
  budget?: { usd: number };
  label?: string;
};

export type AgentGenerateRequest = Omit<AgentRunRequest, "agent" | "tools"> & {
  system?: string;
};

export type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  /** Null when the host could not price the usage. */
  costUsd: number | null;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
};

type AgentOutcome<T> =
  | { status: "ok"; output: T; text: string }
  | { status: "stopped"; reason: "budget" | "cancelled" | "watcher"; partial?: string }
  | {
      status: "error";
      reason: "invalid_output" | "refused" | "not_allowed" | "unavailable";
      detail?: string;
    };

export type AgentRunResult<T = unknown> = AgentOutcome<T> & {
  usage: AgentUsage;
  trace: string;
};

export type AgentModelInfo = {
  id: string;
  roles: readonly string[];
  efforts: readonly AgentEffort[];
  supports: { tools: boolean; structuredOutput: boolean };
  contextTokens?: number;
  price?: { inputPerMTok: number; outputPerMTok: number; currency: "USD" };
  /** ISO date when retirement is known. */
  retiresOn?: string;
  /** Project-authorized eval scores by eval name. */
  scores?: Readonly<Record<string, number>>;
};

export interface Agents {
  run<T = string>(request: AgentRunRequest): Promise<AgentRunResult<T>>;
  /** One model attempt with no tools. */
  generate<T = string>(request: AgentGenerateRequest): Promise<AgentRunResult<T>>;
  /** Results keep the order of the input items. */
  parallel<I, R>(
    items: readonly I[],
    each: (item: I, index: number) => Promise<R>,
    options?: { concurrency?: number },
  ): Promise<R[]>;
  /** Applies a trace label to later calls in the current branch. */
  phase(name: string): void;
  /** Null means there is no dollar ceiling on the current scope. */
  budget(): Promise<{ usdLeft: number | null }>;
  models(): Promise<readonly AgentModelInfo[]>;
}

type AgentCodePin = {
  file: string;
  export: string;
  versionId: string;
  bundleHash: SnapshotDigest;
  executionHash: SnapshotDigest;
};

export type AgentCallSite = {
  door: "developer" | "code_tool" | "code_flow" | "workflow_step" | "agent_tool";
  /** Branch-local journal path, for example c1/i0/c0. */
  call: string;
  code?: AgentCodePin;
};

type AgentParent =
  | { kind: "harness"; sessionId: string; turnId: string; toolCallId?: string; stepId?: string }
  | { kind: "workflow"; runId: string; stepPath: string };

type ResolvedAgentModel = { id: string; bindingHash: SnapshotDigest } & (
  | { from: "call" | "agent" | "inherit" }
  | { from: "role"; role: string; selectedBy: "call" | "agent" }
);

export type ResolvedAgentRun = {
  runId: string;
  parent: AgentParent;
  depth: 1;
  callSite: AgentCallSite;
  specHash: SnapshotDigest;
  instructions: string;
  tools: readonly string[];
  output: AgentOutputSpec;
  model: ResolvedAgentModel;
  effort: { level: AgentEffort; from: "call" | "agent" | "default" };
  prompt: Json;
  /** The call's original ceiling. Null means it shares the parent allowance. */
  budgetUsd: number | null;
  label?: string;
  phase?: string;
} & (
  | { kind: "run"; agent: { name: string } | { inline: SnapshotDigest } }
  | { kind: "generate"; agent: { generate: true } }
);

export type AgentRunnerIO = {
  /** The host-bound, metered model facade for this occurrence. */
  readonly model: Exclude<LanguageModel, string>;
  callTool(name: string, args: Json): Promise<CodeToolCallResult>;
  /** Checks the live authority bound to the run. */
  assertCurrent(): Promise<void>;
  readonly signal: AbortSignal;
};

export interface AgentRunner {
  readonly identity: string;
  /** Output validation failures return invalid_output for the caller to handle. */
  run(
    run: ResolvedAgentRun,
    io: AgentRunnerIO,
  ): Promise<AgentOutcome<Json> & { repairAttempts: 0 }>;
}
