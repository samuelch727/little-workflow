import type { Json } from "../json-value.js";

export type TriggerWhen =
  | { kind: "cron"; cron: string; timezone: string }
  | { kind: "every"; every: string }
  | { kind: "at"; at: string }
  | { kind: "event"; event: string };

/** A check source file and its JSON arguments. Hosted Python runs in a separate check container. */
export type TriggerScript = { path: string; args?: Json };

type TriggerTurn = { kind: "turn"; prompt: string; session?: "here" | "new" | (string & {}) };

export type TriggerThen =
  | TriggerTurn
  | { kind: "workflow"; workflow: string; input?: Json }
  | { kind: "notify" };

/** Authoring shorthand for a turn is normalized to `kind: "turn"` in the stored spec. */
export type TriggerThenInput = TriggerThen | Omit<TriggerTurn, "kind">;

export type TriggerSpec = {
  id: string;
  when: TriggerWhen;
  check?: TriggerScript | { inline: true };
  then: TriggerThen;
  /** Repeating timed checks default to edge firing. One-time, event and unchecked triggers use each occurrence. */
  fire?: "edge" | "every";
  /** `at` is always once. */
  once?: boolean;
  description?: string;
};

/** This option only applies after the developer enables agent-created triggers. */
export type TriggerOptions = {
  /** Defaults to `auto` for an enabled capability. The owner can require `ask`. */
  approval?: "auto" | "ask";
};

export type TriggerEvent = {
  id: string;
  name: string;
  data: Json;
  at: string;
  from: "server" | "agent" | "littledb";
  /** Host-authored references encode [agent, scope, typed owner, trigger id]. */
  cause: readonly string[];
};

export type TriggerEmitter = (name: string, data: Json) => Promise<void>;
/** A deterministic occurrence key may be supplied by a durable workflow step. */
export type TriggerEventSink = (name: string, data: Json, occurrenceKey?: string) => Promise<void>;

export type TriggerToolError = Error & {
  name: "TriggerToolError";
  reason: "tool_refused" | "tool_failed";
  tool: string;
};

export type TriggerCheckContext<Args extends Json = Json> = {
  /** Invocation-bound read tools, those of MCP servers included. Refused and failed calls throw `TriggerToolError`. */
  tools: Readonly<Record<string, (input?: Json) => Promise<Json>>>;
  args: Args;
  event?: TriggerEvent;
  state: Json | null;
  now: string;
  trigger: { id: string; lastCheckedAt?: string; lastFiredAt?: string; fires: number };
  log(...values: Json[]): void;
};

/** An omitted state preserves the previous value. A null state clears it. */
export type TriggerCheckResult = boolean | { fire: boolean; data?: Json; state?: Json | null; note?: string };

export type TriggerCheck<Args extends Json = Json> = (
  context: TriggerCheckContext<Args>,
) => TriggerCheckResult | Promise<TriggerCheckResult>;

/** The host uses `deadline` for the shared code wall and names platform limits separately. */
export type TriggerRunError =
  | { reason: "threw" | "tool_refused" | "tool_failed" | "deadline" | "invalid_result"; message: string }
  | { reason: "platform_limit"; limit: string; message: string };

export type TriggerRunRecord = {
  at: string;
  /** Host-measured elapsed time. Compute usage is accounted for separately. */
  ms: number;
  status: "ok" | "failed" | "skipped";
  result?: { fire: boolean; data?: Json; note?: string };
  error?: TriggerRunError;
  calls: readonly { tool: string; input: Json; ms: number; ok: boolean }[];
  logs: readonly Json[];
  fired: boolean;
};

export type TriggerTypeDiagnostic = {
  file?: string;
  /** One-based source coordinates, when available. */
  line?: number;
  column?: number;
  message: string;
};

export type SetTriggerInput = Omit<TriggerSpec, "check" | "then"> & {
  script?: string;
  args?: Json;
  then: TriggerThenInput;
};

export type SetTriggerResult =
  | { status: "armed"; id: string; snapshot?: string; cases: { passed: number }; first?: TriggerRunRecord; next?: string }
  | { status: "pending"; id: string; reason: "owner_approval" }
  | { status: "refused"; reason: "type_error"; message: string; details: readonly TriggerTypeDiagnostic[] }
  | {
    status: "refused";
    reason: "invalid" | "script_not_found" | "case_failed" | "first_run_failed" | "needs_signed_user" | "test_run";
    message: string;
    details?: Json;
  };

export type TriggerCase = {
  name: string;
  args?: Json;
  event?: TriggerEvent;
  state?: Json | null;
  tools: readonly { tool: string; input?: Json; output: Json }[];
  expect: { fire: boolean; data?: Json; state?: Json | null };
};

export type TestTriggerInput = {
  script: string;
  args?: Json;
  event?: TriggerEvent;
  state?: Json | null;
  case?: string;
};

export type TestTriggerResult = {
  record: TriggerRunRecord;
  state: Json | null;
  case: Json;
} & (
  | { status?: undefined; reason?: undefined; message?: undefined }
  | { status: "refused"; reason: "script_not_found" | "invalid" | "test_run"; message: string }
);

export type RemoveTriggerResult = { removed: boolean; reason?: "test_run" };

/** The same wake data is available in the turn context and in the model's prompt. */
export type TriggerWakeContext = {
  trigger: string;
  firedAt: string;
  count: number;
  late?: true;
  data?: Json;
  error?: TriggerRunError;
  logs?: readonly Json[];
};

/** The host selects the source. Experiments, shadows and replays only use saved or recorded cases. */
export type TriggerTestSource =
  | { kind: "live" }
  | { kind: "saved"; name: string }
  | { kind: "recorded"; case: TriggerCase };

export type TriggerWakeRefusal = { reason: "capacity" | "permanent"; message: string };

export type TriggerListEntry = {
  spec: TriggerSpec;
  snapshot?: string;
  scriptChanged?: boolean;
  lastRun?: TriggerRunRecord;
  lastFiredAt?: string;
  fires: number;
  costUsd: number;
} & (
  | { status: "armed" | "paused" | "pending" | "disarmed" }
  | { status: "suspended"; reason: "signing_generation_rotated" }
  | { status: "failed"; reason: "permanent_refusal"; message: string }
);

/**
 * Host port bound to one verified scope, owner, and session. A signed owner's grant is
 * revoked on removal, erase, or signing-generation rotation. Their next verified turn
 * re-grants suspended triggers under the current generation.
 */
export type HarnessTriggerStore = {
  set(input: SetTriggerInput): Promise<SetTriggerResult>;
  test(input: TestTriggerInput, source: TriggerTestSource): Promise<TestTriggerResult>;
  list(): Promise<readonly TriggerListEntry[]>;
  remove(id: string): Promise<RemoveTriggerResult>;
};

/** Metadata for the deployment manifest. Prompts, inputs and source live in the bundle. */
export type TriggerManifestEntry = Pick<TriggerSpec, "id" | "when" | "description"> & {
  fire: NonNullable<TriggerSpec["fire"]>;
  once: boolean;
  check?: { kind: "script" | "inline"; snapshot: string };
  then: TriggerThen["kind"];
};
