import type {
  HarnessExecutionSnapshot,
  SnapshotContent,
  SnapshotDigest,
} from "./execution-snapshot.js";
import type { HarnessRequest, Json } from "./harness-contract-v1/harness.js";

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
export interface CodeIO {
  callTool(name: string, args: Json): Promise<CodeToolCallResult>;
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
  /** Absolute Unix epoch milliseconds. Neither retries nor tool calls extend it. */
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

export interface CodeRunner {
  run(
    bundle: CodeBundle,
    entry: CodeEntryPoint,
    input: Json,
    io: CodeIO,
    limits: Readonly<CodeRunLimits>,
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

export type CodeToolDefinition = CodeEntryPoint & {
  name: string;
  description: string;
  inputSchema: CodeSchema;
  outputSchema?: CodeSchema;
  calls: readonly string[];
  hides?: readonly string[];
};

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
export type CodeFlow<Models extends InstalledModels> = {
  steps: readonly [CodeFlowStep<Models>, ...CodeFlowStep<Models>[]];
  agents: Readonly<
    Record<string, { prompt: string; model: ModelSlot<Models>; tools: readonly string[] }>
  >;
};

export type CodeFlowStepInput = { previous: Json };

export type HarnessCodeBlock<Models extends InstalledModels> = {
  /** TypeScript source keyed by normalized, version-relative path. */
  files: Readonly<Record<string, string>>;
  tools: readonly CodeToolDefinition[];
  shapers: readonly CodeResultShaper[];
  /** The sole configured filler is the active filler for the reply. */
  outputs: readonly [] | readonly [CodeOutputFiller];
  flow?: CodeFlow<Models>;
};

export type HarnessCodeVersionRequest<Models extends InstalledModels> = Omit<
  HarnessRequest,
  "harnessFormat"
> & {
  harnessFormat: 2;
  code: HarnessCodeBlock<Models>;
};

export type HarnessCodeVersionContent<Models extends InstalledModels> = Omit<
  SnapshotContent,
  "harnessFormat"
> & {
  harnessFormat: 2;
  code: HarnessCodeBlock<Models>;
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

export type HarnessCodeExecutionSnapshot<Models extends InstalledModels> = Omit<
  HarnessExecutionSnapshot,
  "format" | "content" | "pins"
> & {
  format: 2;
  content: HarnessCodeVersionContent<Models>;
  pins: HarnessExecutionSnapshot["pins"] & { code: CodeSnapshotPins };
};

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
