import type { HarnessInputType } from "@little-stack/harness";
import type { Output } from "ai";
import { z } from "zod";
import type { DeclaredShapes, OutputShape, ShapeHash, ShapeKey, ShapeSides } from "./contract.js";
import { sha256Hex } from "./util.js";

export type HarnessShapeSource = {
  readonly config: {
    readonly inputTypes?: Readonly<Record<string, Pick<HarnessInputType, "inputSchema" | "output">>> | undefined;
  };
};
export type WorkflowShapeSource = {
  readonly id: string;
  readonly inputSchema?: unknown;
  readonly output?: unknown;
  readonly outputSchema?: unknown;
};

// S1 normalization and comparison from LittleDB core (3bebee95ed9ae4528447d247a18a41cf4209107a).
// Keep the behavior in sync with packages/core/src/outputShape.ts and the shared output-shape vectors.
export type ShapeDifference = {
  path: string;
  change:
    | "added_optional" | "added_required" | "removed" | "type_changed" | "required_changed"
    | "choices_changed" | "limit_changed" | "description_changed" | "unknown";
};

export type ShapeComparison = {
  kind: "same" | "compatible" | "breaking";
  differences: ShapeDifference[];
};

const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const subschemas = new Set([
  "additionalItems", "additionalProperties", "contains", "if", "then", "else", "items", "not",
  "propertyNames", "unevaluatedItems", "unevaluatedProperties",
]);
const annotations = new Set(["description", "title", "examples"]);
const limits = new Set(["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"]);
const unions = new Set(["anyOf", "oneOf"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// This canonical representation is also used for SDK shape hashes.
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().flatMap(key => {
    const member = value[key];
    return member === undefined ? [] : [[key, sortKeys(member)]];
  }));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortByJson(values: unknown[]): unknown[] {
  return values.map(item => ({ item, json: canonicalJson(item) }))
    .sort((left, right) => compareText(left.json, right.json))
    .map(({ item }) => item);
}

function normalizeKeyword(keyword: string, value: unknown, validationOnly: boolean): unknown {
  if (schemaMaps.has(keyword) && isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeNode(child, validationOnly)]));
  }
  if ((schemaLists.has(keyword) || keyword === "items") && Array.isArray(value)) {
    const children = value.map(child => normalizeNode(child, validationOnly));
    return validationOnly && unions.has(keyword) ? sortByJson(children) : children;
  }
  if (subschemas.has(keyword)) return normalizeNode(value, validationOnly);
  if ((keyword === "required" || keyword === "enum") && Array.isArray(value)) {
    return sortByJson(value);
  }
  return value;
}

function normalizeNode(value: unknown, validationOnly = false): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([keyword, child]) => {
    if (keyword === "$schema" || keyword === "$id" || keyword === "$comment") return [];
    if (validationOnly && annotations.has(keyword)) return [];
    return [[keyword, normalizeKeyword(keyword, child, validationOnly)]];
  }));
}

/** Keep annotations that reach the model and preserve opaque JSON values such as literals. */
export function normalizeShape(schema: OutputShape): OutputShape {
  return normalizeNode(schema) as OutputShape;
}

export function shapeHash(schema: OutputShape): ShapeHash {
  return `sha256:${sha256Hex(canonicalJson(normalizeShape(schema)))}`;
}

function pointer(path: string, key: string): string {
  return `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function keysOf(left: Record<string, unknown>, right: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
}

function stringSet(value: unknown): Set<string> | undefined {
  if (value === undefined) return new Set();
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return new Set(value);
  return undefined;
}

function equal(left: unknown, right: unknown): boolean {
  return left === right || canonicalJson(left) === canonicalJson(right);
}

function isSchema(value: unknown): value is OutputShape {
  return typeof value === "boolean" || isRecord(value);
}

function narrowsAdditionalProperties(older: Record<string, unknown>, field: unknown): boolean {
  const validation = normalizeNode(field, true);
  if (validation === true || (isRecord(validation) && Object.keys(validation).length === 0)) return false;
  if (Object.hasOwn(older, "patternProperties")) return true;
  if (older.additionalProperties === false) return false;
  return !equal(validation, normalizeNode(older.additionalProperties ?? true, true));
}

function compareProperties(
  older: Record<string, unknown>, newer: Record<string, unknown>, path: string, differences: ShapeDifference[],
): void {
  const oldProperties = older.properties === undefined ? {} : older.properties;
  const newProperties = newer.properties === undefined ? {} : newer.properties;
  const oldRequired = stringSet(older.required);
  const newRequired = stringSet(newer.required);
  const propertiesPath = pointer(path, "properties");
  const requiredPath = pointer(path, "required");

  if (!oldRequired || !newRequired) {
    if (!equal(older.required, newer.required)) differences.push({ path: requiredPath, change: "unknown" });
  }
  if (!isRecord(oldProperties) || !isRecord(newProperties)) {
    if (!equal(older.properties, newer.properties)) differences.push({ path: propertiesPath, change: "unknown" });
    return;
  }

  for (const key of keysOf(oldProperties, newProperties)) {
    const propertyPath = pointer(propertiesPath, key);
    if (!Object.hasOwn(newProperties, key)) {
      differences.push({ path: propertyPath, change: "removed" });
    } else if (!Object.hasOwn(oldProperties, key)) {
      if (newRequired?.has(key)) {
        differences.push({ path: propertyPath, change: "added_required" });
      } else {
        differences.push({ path: propertyPath, change: "added_optional" });
        if (oldRequired?.has(key)) differences.push({ path: propertyPath, change: "required_changed" });
        if (narrowsAdditionalProperties(older, newProperties[key])) {
          differences.push({ path: propertyPath, change: "limit_changed" });
        }
      }
    } else {
      if (oldRequired && newRequired && oldRequired.has(key) !== newRequired.has(key)) {
        differences.push({ path: propertyPath, change: "required_changed" });
      }
      compareNode(oldProperties[key], newProperties[key], propertyPath, differences);
    }
  }

  if (oldRequired && newRequired) {
    for (const key of new Set([...oldRequired, ...newRequired])) {
      if (!Object.hasOwn(oldProperties, key) && !Object.hasOwn(newProperties, key) && oldRequired.has(key) !== newRequired.has(key)) {
        differences.push({ path: pointer(requiredPath, key), change: "required_changed" });
      }
    }
  }
}

function indexedBranches(branches: OutputShape[]) {
  return branches.map((schema, index) => ({
    schema,
    index,
    validation: canonicalJson(normalizeNode(schema, true)),
    full: canonicalJson(schema),
  })).sort((left, right) => compareText(left.validation, right.validation) || compareText(left.full, right.full));
}

function compareUnion(older: unknown, newer: unknown, path: string, differences: ShapeDifference[]): void {
  if (!Array.isArray(older) || !older.every(isSchema) || !Array.isArray(newer) || !newer.every(isSchema)) {
    differences.push({ path, change: "choices_changed" });
    return;
  }
  const left = indexedBranches(older);
  const right = indexedBranches(newer);
  if (left.length !== right.length || left.some((branch, index) => branch.validation !== right[index]?.validation)) {
    differences.push({ path, change: "choices_changed" });
    return;
  }
  // Match exact branches first so a description change does not also move an unchanged branch.
  const unmatchedLeft = [];
  const unmatchedRight = [];
  let a = 0;
  let b = 0;
  while (a < left.length && b < right.length) {
    const oldBranch = left[a]!;
    const newBranch = right[b]!;
    const order = compareText(oldBranch.validation, newBranch.validation) || compareText(oldBranch.full, newBranch.full);
    if (order === 0) {
      a++;
      b++;
    } else if (order < 0) {
      unmatchedLeft.push(oldBranch);
      a++;
    } else {
      unmatchedRight.push(newBranch);
      b++;
    }
  }
  const oldBranches = unmatchedLeft.concat(left.slice(a));
  const newBranches = unmatchedRight.concat(right.slice(b));
  for (const [index, branch] of newBranches.entries()) {
    compareNode(oldBranches[index]!.schema, branch.schema, pointer(path, String(branch.index)), differences);
  }
}

function compareNode(older: unknown, newer: unknown, path: string, differences: ShapeDifference[]): void {
  if (older === newer) return;
  if (!isRecord(older) || !isRecord(newer)) {
    if (!equal(older, newer)) {
      differences.push({ path, change: isSchema(older) && isSchema(newer) ? "type_changed" : "unknown" });
    }
    return;
  }

  compareProperties(older, newer, path, differences);
  for (const keyword of keysOf(older, newer)) {
    if (keyword === "properties" || keyword === "required") continue;
    const left = Object.hasOwn(older, keyword) ? older[keyword] : undefined;
    const right = Object.hasOwn(newer, keyword) ? newer[keyword] : undefined;
    const childPath = pointer(path, keyword);
    if (equal(left, right)) continue;

    let change: ShapeDifference["change"];
    if (unions.has(keyword)) {
      compareUnion(left, right, childPath, differences);
      continue;
    } else if (keyword === "additionalProperties") {
      if ((left ?? true) === (right ?? true)) continue;
      if (isRecord(left) && isRecord(right)) {
        compareNode(left, right, childPath, differences);
        continue;
      }
      change = "limit_changed";
    } else if (keyword === "items" || keyword === "propertyNames") {
      if (isSchema(left) && isSchema(right)) {
        compareNode(left, right, childPath, differences);
        continue;
      }
      change = Array.isArray(left) || Array.isArray(right) ? "unknown" : keyword === "items" ? "type_changed" : "limit_changed";
    } else if (keyword === "enum" || keyword === "const") {
      change = "choices_changed";
    } else if (keyword === "type") {
      change = "type_changed";
    } else if (limits.has(keyword)) {
      change = "limit_changed";
    } else {
      change = annotations.has(keyword) ? "description_changed" : "unknown";
    }
    differences.push({ path: childPath, change });
  }
}

/** Compare an older revision to a newer one, using JSON Pointers for the reported locations. */
export function compareShapes(older: OutputShape, newer: OutputShape): ShapeComparison {
  const differences: ShapeDifference[] = [];
  compareNode(normalizeShape(older), normalizeShape(newer), "", differences);
  differences.sort((left, right) => compareText(left.path, right.path) || compareText(left.change, right.change));
  if (differences.length === 0) return { kind: "same", differences };
  const compatible = differences.every(({ change }) => change === "added_optional" || change === "description_changed");
  return { kind: compatible ? "compatible" : "breaking", differences };
}

function zodShape(schema: z.ZodType, io: "input" | "output"): OutputShape | undefined {
  try {
    return z.toJSONSchema(schema, { io });
  } catch {
    return undefined;
  }
}

/**
 * The shape of a Harness output or per-call override. Raw Zod exposes the parsed value's
 * schema directly. The AI SDK's stock Output modes expose their response formats, with
 * array and choice envelopes unwrapped here. Parser transformations inside an Output are opaque.
 */
export async function harnessOutputShape(output: Output.Output | z.ZodType): Promise<OutputShape | undefined> {
  if (output instanceof z.ZodType) return zodShape(output, "output");
  const mode = output.name;
  if (mode !== "text" && mode !== "json" && mode !== "object" && mode !== "array" && mode !== "choice") return undefined;

  let schema: unknown;
  try {
    const format = await output.responseFormat;
    if (mode === "text") return format?.type === "text" ? { type: "string" } : undefined;
    if (format?.type !== "json") return undefined;
    schema = format.schema;
  } catch {
    return undefined;
  }
  if (mode === "json") return schema === undefined ? true : undefined;
  if (mode === "object") return isRecord(schema) || typeof schema === "boolean" ? schema : undefined;
  if (!isRecord(schema) || !isRecord(schema.properties)) return undefined;

  // The AI SDK checks a provider envelope and then returns the value inside it. Definitions
  // hoisted by Output.array still belong at the root so its item references keep resolving.
  const member = schema.properties[mode === "array" ? "elements" : "result"];
  if (!isRecord(member) || member.type !== (mode === "array" ? "array" : "string")) return undefined;
  const { $schema, $defs, definitions } = schema;
  return {
    ...($schema === undefined ? {} : { $schema }),
    ...($defs === undefined ? {} : { $defs }),
    ...(definitions === undefined ? {} : { definitions }),
    ...member,
  };
}

export type WorkflowSchemas = Pick<typeof import("@little-stack/workflow/internals"), "authoredWorkflowOutputSchema" | "normalizeSchema">;

/** Extract the schemas declared by a Harness or a workflow without running it. */
export async function declaredShapes(
  thing: HarnessShapeSource | WorkflowShapeSource,
  loadWorkflow: () => Promise<WorkflowSchemas> = () => import("@little-stack/workflow/internals"),
): Promise<DeclaredShapes> {
  if ("config" in thing) {
    const result: Record<ShapeKey, ShapeSides> = Object.create(null);
    for (const [key, { inputSchema, output }] of Object.entries(thing.config.inputTypes ?? {})) {
      if (output === undefined) continue;
      const outputShape = await harnessOutputShape(output);
      const inputShape = inputSchema === undefined ? undefined : zodShape(inputSchema, "input");
      if (outputShape === undefined && inputShape === undefined) continue;
      result[key] = {
        ...(inputShape === undefined ? {} : { input: inputShape }),
        ...(outputShape === undefined ? {} : { output: outputShape }),
      };
    }
    return result;
  }

  // Workflow is an optional peer. Only load its normalization for a workflow definition.
  const { authoredWorkflowOutputSchema, normalizeSchema } = await loadWorkflow();
  const output = authoredWorkflowOutputSchema(thing);
  const input = thing.inputSchema === undefined ? undefined : normalizeSchema(thing.inputSchema);
  return { workflow: { ...(input === undefined ? {} : { input }), output } };
}
