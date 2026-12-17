import type {
  HarnessExecutionSnapshot,
  SnapshotContent,
  SnapshotDigest,
} from "./execution-snapshot.js";
import type { HarnessRequest, Json } from "./harness-contract-v1/harness.js";

import type { Agents, AgentSpec } from "./sub-agents/contract.js";

export type CodeSchema = Record<string, Json>;

export type CodeEntryPoint = {
  file: string;
  export: string;
};

/** Verified ESM text keyed by the corresponding version-relative source path. */
export type CodeBundle = {
  hash: SnapshotDigest;
  modules: Readonly<Record<string, string>>;
};

export type CodeToolCallResult =
  | { status: "ok"; value: Json }
  | {
      status: "error";
      reason: "denied" | "invalid_args" | "expired" | "unavailable" | "effect_uncertain";
    };

/** The host binds the tool handle to one invocation and closes it when that invocation ends. */
export interface LegacyCodeIO {
  callTool(name: string, args: Json): Promise<CodeToolCallResult>;
}

export interface CodeIO extends LegacyCodeIO {
  agents: Agents;
}

export type CodeModuleExport<Input extends Json = Json, Output extends Json = Json> = (
  input: Input,
  io: CodeIO,
) => Output | Promise<Output>;

export type CodeRunLimits = {
  /** The CPU budget is subject to the runner's enforcement capabilities. */
  cpuMs: number;
  memoryBytes: number;
  outputBytes: number;
  /** Initial wall cutoff in Unix epoch milliseconds. Format 3 runners use invocation timing when supplied. */
  deadlineAtMs: number;
};

export type CodeRunFailure =
  | {
      reason: "deadline_exceeded";
      cancellation: "confirmed" | "unconfirmed";
    }
  | {
      reason:
        | "authorization_lost"
        | "cpu_limit"
        | "execution_failed"
        | "invalid_input"
        | "invalid_output"
        | "memory_limit"
        | "resource_limit"
        | "result_too_large"
        | "runner_unavailable"
        | "tool_denied";
    };

/** A fallback result asks the host to decide what may happen next. */
export type CodeRunnerResult =
  | { status: "ok"; value: Json }
  | ({ status: "fallback" } & CodeRunFailure);

/** JSON-only operations from one sandbox invocation. */
export type CodeInvocationOperation = { position: string; phase?: string } & (
  | { kind: "callTool"; name: string; args: Json }
  | { kind: "run"; request: Json }
  | { kind: "generate"; request: Json }
  | { kind: "budget" | "models" }
  | { kind: "parallel"; cardinality: number }
);

/** Trusted host bridge. Guest code receives only the CodeIO facade. */
export type CodeInvocationBroker = (operation: CodeInvocationOperation) => Promise<Json>;

/** Trusted runner control for the format 3 guest wall. */
export type CodeInvocationTiming = {
  readonly signal: AbortSignal;
  remainingMs(): number;
  /** Supply only when the guest has no runnable work. Clear before running it again. */
  waitForAgents(positions: readonly string[]): void;
};

/** Trusted format 3 inputs fixed before evaluating any module in the bundle. */
export type CodeInvocationInputs = Readonly<{
  /** Frozen guest clock for Date.now(), new Date() and Date(). It never measures elapsed time. */
  clockMs: number;
  /** 128 bits encoded as 32 lowercase hexadecimal digits. */
  branchSeed: string;
}>;

export interface CodeRunner {
  run(
    bundle: CodeBundle,
    entry: CodeEntryPoint,
    input: Json,
    io: LegacyCodeIO,
    limits: Readonly<CodeRunLimits>,
  ): Promise<CodeRunnerResult>;
  /** Format 3 entry with an invocation-local sub-agent broker. */
  runFormat3?(
    bundle: CodeBundle,
    entry: CodeEntryPoint,
    input: Json,
    io: CodeInvocationBroker,
    limits: Readonly<CodeRunLimits>,
    timing: CodeInvocationTiming | undefined,
    inputs: CodeInvocationInputs,
  ): Promise<CodeRunnerResult>;
}

/** Set by the host after checking current policy, disclosure and effect state. */
export type CodeFallbackDecision = {
  reason: CodeRunFailure["reason"];
} & (
  | { surface: "tool"; path: "raw_tool" | "fail_closed" }
  | { surface: "afterToolResult"; path: "unshaped_result" | "fail_closed" }
  | { surface: "beforeReply"; path: "chat_message" | "fail_closed" }
  | { surface: "flow"; path: "default_flow" | "fail_closed" }
);

export type LegacyCodeToolDefinition = CodeEntryPoint & {
  name: string;
  description: string;
  inputSchema: CodeSchema;
  outputSchema?: CodeSchema;
  calls: readonly string[];
  hides?: readonly string[];
};

export type CodeSpawnDeclarations = {
  spawns?: readonly string[];
  spawnsInline?: boolean;
};

export type CodeToolDefinition = LegacyCodeToolDefinition & CodeSpawnDeclarations;

export type CodeResultShaper = CodeEntryPoint & { tool: string };
export type CodeOutputFiller = CodeEntryPoint & {
  /** The owner-declared names this filler may select. */
  outputs: readonly [string, ...string[]];
};

export type CodeOutputSelection<OutputName extends string = string> =
  | { output: OutputName; value: Json }
  | null;

type InstalledModels = Readonly<Record<string, unknown>>;
/** The host validates wire values against the installed models map. */
type ModelSlot<Models extends InstalledModels> = Extract<keyof Models, string>;

export type CodeFlowStep<Models extends InstalledModels> =
  | {
      kind: "model";
      model: ModelSlot<Models>;
      prompt: string;
      /** Narrows the authorized model-facing catalog. Omission uses it all and [] allows none. */
      tools?: readonly string[];
    }
  | ({ kind: "code" } & CodeEntryPoint)
  | { kind: "agent"; agent: string };

/** Replaces the default loop and supplies the last step's value as the draft reply. */
export type LegacyCodeFlow<Models extends InstalledModels> = {
  steps: readonly [CodeFlowStep<Models>, ...CodeFlowStep<Models>[]];
  agents: Readonly<
    Record<string, { prompt: string; model: ModelSlot<Models>; tools: readonly string[] }>
  >;
};

export type CodeFlowStepInput = { previous: Json };

export type LegacyHarnessCodeBlock<Models extends InstalledModels> = {
  /** TypeScript source keyed by normalized, version-relative path. */
  files: Readonly<Record<string, string>>;
  tools: readonly LegacyCodeToolDefinition[];
  shapers: readonly CodeResultShaper[];
  /** The sole configured filler is the active filler for the reply. */
  outputs: readonly [] | readonly [CodeOutputFiller];
  flow?: LegacyCodeFlow<Models>;
};

export type LegacyHarnessCodeVersionRequest<Models extends InstalledModels> = Omit<
  HarnessRequest,
  "harnessFormat"
> & {
  harnessFormat: 2;
  code: LegacyHarnessCodeBlock<Models>;
};

export type LegacyHarnessCodeVersionContent<Models extends InstalledModels> = Omit<
  SnapshotContent,
  "harnessFormat"
> & {
  harnessFormat: 2;
  code: LegacyHarnessCodeBlock<Models>;
};

/** Host-computed pins over immutable code, ABI and owner configuration. */
export type CodeSnapshotPins = {
  files: Readonly<Record<string, { sourceHash: SnapshotDigest; artifactHash: SnapshotDigest }>>;
  sourceHash: SnapshotDigest;
  artifactHash: SnapshotDigest;
  toolchainHash: SnapshotDigest;
  bundleHash: SnapshotDigest;
  policyHash: SnapshotDigest;
  declaredOutputsHash: SnapshotDigest;
};

export type LegacyHarnessCodeExecutionSnapshot<Models extends InstalledModels> = Omit<
  HarnessExecutionSnapshot,
  "format" | "content" | "pins"
> & {
  format: 2;
  content: LegacyHarnessCodeVersionContent<Models>;
  pins: HarnessExecutionSnapshot["pins"] & { code: CodeSnapshotPins };
};

/** Replaces the default loop with one pinned export. */
export type CodeFlow = CodeEntryPoint & CodeSpawnDeclarations & { calls: readonly string[] };

export type HarnessCodeBlock = Omit<LegacyHarnessCodeBlock<Record<string, never>>, "tools" | "flow"> & {
  tools: readonly CodeToolDefinition[];
  agents?: Readonly<Record<string, AgentSpec>>;
  flow?: CodeFlow;
};

export type HarnessCodeVersionRequest = Omit<HarnessRequest, "harnessFormat"> & {
  harnessFormat: 3;
  code: HarnessCodeBlock;
};

export type HarnessCodeVersionContent = Omit<SnapshotContent, "harnessFormat"> & {
  harnessFormat: 3;
  code: HarnessCodeBlock;
};

export type Format3CodeExecutionSnapshot = Omit<HarnessExecutionSnapshot, "format" | "content" | "pins"> & {
  format: 3;
  content: HarnessCodeVersionContent;
  pins: HarnessExecutionSnapshot["pins"] & { code: CodeSnapshotPins };
};

export type HarnessCodeExecutionSnapshot<Models extends InstalledModels = never> =
  [Models] extends [never] ? Format3CodeExecutionSnapshot : LegacyHarnessCodeExecutionSnapshot<Models>;

export type CodeHookInputs = {
  afterToolResult: {
    tool: string;
    result: Json;
    /** Latest user text only when currently authorized, for this invocation alone. */
    turn?: { userMessage: string };
  };
  beforeReply: { draftReply: Json };
};

export type CodeHookPoint = keyof CodeHookInputs;

export type DeclaredOutputKind =
  | "card"
  | "table"
  | "file"
  | "form"
  | "document_edit"
  | "page_ui_tool"
  | "none";

/** The owner registers this schema and presentation kind. */
export type DeclaredOutput = {
  name: string;
  schema: CodeSchema;
  kind: DeclaredOutputKind;
};

/** Delivery uses the name and kind from the declaration and the validated filler value. */
export type FilledCodeOutput = Pick<DeclaredOutput, "name" | "kind"> & { value: Json };
