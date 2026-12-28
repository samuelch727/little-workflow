import { canonicalJson, sha256Digest } from "./canonical.js";

/**
 * How a run reuses the plan of an earlier run of the same workflow.
 *
 * - `"planner_reviewed"` (default): keep the newest plan without a planner call when nothing the
 *   planner reads changed (only input values differ); otherwise the planner keeps, adapts or
 *   replaces it.
 * - `"planner_reviews_each_run"`: the planner reviews the newest plan on every run. Use it when
 *   input values change what the plan should be, such as an input that carries instructions.
 * - `"always_fresh"`: the planner writes a new plan on every run.
 */
export type WorkflowVersionReuseStrategy = "planner_reviewed" | "planner_reviews_each_run" | "always_fresh";

/** True when the strategy shows the planner an earlier plan to review. */
export function plannerReviewsEarlierPlans(strategy: WorkflowVersionReuseStrategy): boolean {
  return strategy === "planner_reviewed" || strategy === "planner_reviews_each_run";
}

export const DEFAULT_WORKFLOW_VERSION_REUSE_STRATEGY: WorkflowVersionReuseStrategy =
  "planner_reviewed";

export function resolveWorkflowVersionReuseStrategy(options: {
  readonly call?: WorkflowVersionReuseStrategy;
  readonly workflow?: WorkflowVersionReuseStrategy;
} = {}): WorkflowVersionReuseStrategy {
  return options.call ?? options.workflow ?? DEFAULT_WORKFLOW_VERSION_REUSE_STRATEGY;
}

export type ConcreteInputStructure =
  | { readonly kind: "null" }
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | {
      readonly kind: "array";
      readonly length: "empty" | "single" | "many";
      readonly elements: readonly ConcreteInputStructure[];
    }
  | {
      readonly kind: "object";
      readonly fields: readonly (readonly [string, ConcreteInputStructure])[];
    };

export function concreteInputStructure(value: unknown): ConcreteInputStructure {
  if (value === null) {
    return { kind: "null" };
  }
  switch (typeof value) {
    case "string":
      return { kind: "string" };
    case "number":
      return { kind: "number" };
    case "boolean":
      return { kind: "boolean" };
    case "object":
      if (Array.isArray(value)) {
        return {
          kind: "array",
          length: arrayLengthCategory(value.length),
          elements: uniqueStructures(value.map((entry) => concreteInputStructure(entry))),
        };
      }
      return {
        kind: "object",
        fields: Object.entries(value as Record<string, unknown>)
          .sort(([left], [right]) => compareStrings(left, right))
          .map(([key, entry]) => [key, concreteInputStructure(entry)] as const),
      };
    default:
      return { kind: "null" };
  }
}

/**
 * True when steps planned for an input of the first structure know every part of the second: it has
 * no field, list entry or type of value that the planner never saw.
 */
export function inputStructureCovers(planned: ConcreteInputStructure, actual: ConcreteInputStructure): boolean {
  if (planned.kind === "object" && actual.kind === "object") {
    const fields = new Map(planned.fields);
    return actual.fields.every(([key, entry]) => {
      const known = fields.get(key);
      return known !== undefined && inputStructureCovers(known, entry);
    });
  }
  if (planned.kind === "array" && actual.kind === "array") {
    return actual.elements.every((entry) => planned.elements.some((known) => inputStructureCovers(known, entry)));
  }
  return planned.kind === actual.kind;
}

export function concreteInputStructureHash(value: unknown): string {
  return sha256Digest(concreteInputStructure(value));
}

function arrayLengthCategory(length: number): "empty" | "single" | "many" {
  if (length === 0) {
    return "empty";
  }
  return length === 1 ? "single" : "many";
}

function uniqueStructures(
  structures: readonly ConcreteInputStructure[],
): readonly ConcreteInputStructure[] {
  const byCanonical = new Map<string, ConcreteInputStructure>();
  for (const structure of structures) {
    byCanonical.set(canonicalJson(structure), structure);
  }
  return [...byCanonical.entries()]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([, structure]) => structure);
}

function compareStrings(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}
