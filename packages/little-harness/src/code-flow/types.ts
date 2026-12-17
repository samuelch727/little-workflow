import type { SnapshotDigest } from "../execution-snapshot.js";
import type { Json } from "../harness-contract-v1/harness.js";
import type {
  CodeBundle, CodeFallbackDecision, CodeHookInputs, CodeRunLimits, CodeRunner, DeclaredOutput,
  LegacyHarnessCodeExecutionSnapshot,
} from "../reviewer-code-contract.js";

export type CodeFlowValue = Json;

export type CodeFlowScope = {
  /** Opaque host binding of tenant, project, installation, deployment, principal and session/claim. */
  readonly binding: string;
  readonly grant: string;
  readonly revision: string;
};

export type CodeFlowCaller = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId?: string;
};

export type CodeFlowGrant = CodeFlowScope & {
  readonly models: Readonly<Record<string, string>>;
  readonly tools: readonly string[];
};

export type CodeFlowPolicy = {
  readonly capabilityPolicyHash: SnapshotDigest;
  readonly flow: {
    readonly models: Readonly<Record<string, string>>;
    /** Installed, admitted model-facing tools with a host-enforced non-mutating effect. */
    readonly readTools: readonly string[];
    readonly maxSteps: number;
    readonly child?: { readonly runner: string; readonly resultAuthority: string };
    readonly workflowAdapter?: "little-workflow/pinned-code-flow-v1";
  };
  readonly fallback: { readonly defaultFlow: boolean };
  readonly limits: Omit<CodeRunLimits, "deadlineAtMs"> & { readonly wallMs: number };
  readonly toolchain: {
    readonly compilerHash: SnapshotDigest;
    readonly compilerOptionsHash: SnapshotDigest;
    readonly runnerAbiHash: SnapshotDigest;
    readonly typesModuleHash: SnapshotDigest;
  };
  readonly declaredOutputs: Readonly<Record<string, DeclaredOutput>>;
};

export type CodeFlowUse = {
  readonly kind: "open" | "code" | "model" | "read" | "launch" | "join" | "result" | "continue" | "reply" | "fallback";
  readonly name?: string;
  readonly child?: CodeFlowChildBinding;
};

export type CodeFlowModelRequest = {
  readonly slot: string;
  readonly modelIdentity: string;
  readonly prompt: string;
  readonly previous: Json;
  readonly tools: readonly string[];
  readonly readTool: (name: string, input: Json) => Promise<Json>;
  readonly signal: AbortSignal;
  /** The host calls this at the provider dispatch and continuation boundaries. */
  readonly assertCurrent: () => Promise<void>;
};

export type CodeFlowChildBinding = {
  readonly runId: string;
  readonly step: number;
  readonly depth: 1;
  readonly caller?: CodeFlowCaller;
  readonly scope: CodeFlowScope;
  readonly executionHash: SnapshotDigest;
  readonly profileHash: SnapshotDigest;
  readonly grantHash: SnapshotDigest;
  readonly runner: string;
  readonly resultAuthority: string;
  readonly deadlineAtMs: number;
};

export type QualifiedCodeFlowChildRunner = {
  readonly identity: string;
  /** Resolves after the inline child completes and its result is durably committed. */
  run(request: {
    readonly binding: CodeFlowChildBinding;
    readonly previous: Json;
    readonly signal: AbortSignal;
    readonly assertCurrent: () => Promise<void>;
    readonly generate: () => Promise<Json>;
  }): Promise<{ readonly runId: string; readonly receipt: string }>;
};

export type CodeFlowResultAuthority = {
  readonly identity: string;
  /** Atomically reserve once by scope, run ID and step, binding the full record to that key. */
  reserve(request: {
    readonly binding: CodeFlowChildBinding;
    readonly assertCurrent: () => Promise<void>;
  }): Promise<boolean>;
  /** Read an already committed record using the original binding and a current access check. */
  read(request: {
    readonly binding: CodeFlowChildBinding;
    readonly receipt: string;
    readonly assertCurrent: () => Promise<void>;
  }): Promise<{ readonly binding: CodeFlowChildBinding; readonly receipt: string; readonly value: Json } | undefined>;
};

export type CodeFlowFallback = Extract<CodeFallbackDecision, { surface: "flow" }>;

export type CodeFlowTrace = {
  readonly executionHash: SnapshotDigest;
  readonly bundleHash: SnapshotDigest;
  readonly step: number;
  readonly durationMs: number;
} & (
  | { readonly outcome: "ok" }
  | { readonly outcome: "fallback"; readonly reason: CodeFlowFallback["reason"]; readonly path: CodeFlowFallback["path"] }
);

export type PinnedCodeFlow = {
  readonly snapshot: LegacyHarnessCodeExecutionSnapshot<Readonly<Record<string, unknown>>>;
  readonly bundle: CodeBundle;
  readonly policy: CodeFlowPolicy;
  readonly scope: CodeFlowScope;
  readonly runner: CodeRunner;
  readonly deadlineAtMs: number;
  readonly childRunner?: QualifiedCodeFlowChildRunner;
  readonly resultAuthority?: CodeFlowResultAuthority;
  readonly host: {
    /** Resolve the current grant for this exact use. Missing checks, scope or grant refuse the use. */
    authorize(request: {
      readonly runId: string;
      readonly caller?: CodeFlowCaller;
      readonly executionHash: SnapshotDigest;
      readonly scope: CodeFlowScope;
      readonly use: CodeFlowUse;
    }): Promise<CodeFlowGrant | undefined>;
    generate?(request: CodeFlowModelRequest): Promise<Json>;
    readTool?(request: {
      readonly name: string;
      readonly input: Json;
      readonly signal: AbortSignal;
      readonly assertCurrent: () => Promise<void>;
    }): Promise<Json>;
    /** The host projects each crossing through its current disclosure policy. */
    project(value: Json, use: "input" | "step" | "reply"): Promise<Json>;
    /** The 04d owner hook adapter, required when a filler is declared. */
    beforeReply?(input: CodeHookInputs["beforeReply"], assertCurrent: () => Promise<void>): Promise<Json>;
    /** The authorized existing default flow. It must use the guard through dispatch and disclosure. */
    defaultFlow?(request: {
      readonly input: Json;
      readonly decision: CodeFlowFallback & { readonly path: "default_flow" };
      readonly signal: AbortSignal;
      readonly assertCurrent: () => Promise<void>;
    }): Promise<Json>;
    trace(event: CodeFlowTrace): void | Promise<void>;
  };
};

export type CodeFlowTurn = {
  readonly admission: PinnedCodeFlow;
  /** An invocation-only input supplied by the host. */
  readonly input: Json;
};
