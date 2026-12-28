import type { WorkflowVersionLockEnvelope } from "./compiler-lock.js";
import type { LwirWorkflow } from "./lwir.js";
import type { JsonValue, NormalizedSchemaDescriptor } from "./schema.js";

/** Versioned wire format shared with LittleDB. */
export type KeptWorkflowPlan = {
  readonly format: 1;
  readonly lwir: LwirWorkflow;
  readonly hash: `sha256:${string}`;
  readonly lock: WorkflowVersionLockEnvelope;
  /** The input the steps were planned for. Left out of a plan that other people may read. */
  readonly planningInput?: JsonValue;
  readonly inputShape: `sha256:${string}`;
  readonly outputShape: `sha256:${string}`;
};

export type WorkflowContentTool =
  | { readonly kind: "web"; readonly hosts: readonly string[]; readonly secrets?: readonly string[] }
  | { readonly kind: "files" | "memory" }
  | { readonly kind: "mcp"; readonly server: string }
  | { readonly kind: "workflow" | "agent"; readonly slug: string };

/** Field order keyed by the JSON Pointer of each object schema. */
export type WorkflowFieldOrder = Readonly<Record<string, readonly string[]>>;

export type WorkflowContent = {
  readonly goal: string;
  readonly instructions?: string;
  readonly input: NormalizedSchemaDescriptor;
  readonly output: NormalizedSchemaDescriptor;
  readonly models: { readonly default: string; readonly planner?: string };
  readonly tools: readonly WorkflowContentTool[];
  readonly knowledge?: { readonly files: readonly JsonValue[] };
  readonly plan?: KeptWorkflowPlan;
  readonly limits: { readonly maxUsd: number; readonly maxSteps: number };
  readonly layout?: { readonly input?: WorkflowFieldOrder; readonly output?: WorkflowFieldOrder };
};
