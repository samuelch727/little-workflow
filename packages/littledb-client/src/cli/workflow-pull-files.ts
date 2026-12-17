import type { JSONSchema } from "zod/v4/core";

export type WorkflowSchema = boolean | JSONSchema.JSONSchema;
export type WorkflowFieldOrder = Readonly<Record<string, readonly string[]>>;

export function fieldOrder<T>(fields: Readonly<Record<string, T>>, order: readonly string[] | undefined): [string, T][] {
  if (order === undefined) return Object.entries(fields);
  const names = new Set([...order, ...Object.keys(fields)]);
  return [...names].filter(name => Object.hasOwn(fields, name)).map(name => [name, fields[name]!]);
}

export function pointerAt(pointer: string, field: string | number): string {
  return `${pointer}/${String(field).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

/** Format schema source in the requested order, including numeric property names. */
function schemaSource(
  value: unknown,
  order?: WorkflowFieldOrder,
  pointer = "",
  depth = 0,
  orderedKeys?: readonly string[],
): string {
  const indent = "  ".repeat(depth);
  const childIndent = `${indent}  `;
  if (Array.isArray(value)) {
    const values = value.map((entry, index) => schemaSource(entry, order, pointerAt(pointer, index), depth + 1));
    return values.length === 0 ? "[]" : `[\n${values.map(entry => childIndent + entry).join(",\n")}\n${indent}]`;
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const fields = fieldOrder(value as Record<string, unknown>, orderedKeys).map(([key, entry]) => {
    const names = key === "properties" ? order?.[pointer] : undefined;
    const data = schemaSource(entry, order, pointerAt(pointer, key), depth + 1, names);
    return `${childIndent}${sourceKey(key)}: ${data}`;
  });
  return fields.length === 0 ? "{}" : `{\n${fields.join(",\n")}\n${indent}}`;
}

function sourceKey(key: string): string {
  // A computed key preserves an own property named __proto__ in a JavaScript object literal.
  return key === "__proto__" ? '["__proto__"]' : JSON.stringify(key);
}

export function renderHostedWorkflowSource(workflow: {
  readonly slug: string;
  readonly goal: string;
  readonly instructions?: string;
  readonly input: WorkflowSchema;
  readonly output: WorkflowSchema;
  readonly models: { readonly default: string; readonly planner?: string };
  readonly layout?: { readonly input?: WorkflowFieldOrder; readonly output?: WorkflowFieldOrder };
}): string {
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  return [
    'import { defineWorkflow, output } from "@little-stack/workflow";',
    "",
    // Preserve the hosted JSON Schema keywords when the generated workflow is loaded.
    `const input = ${schemaSource(workflow.input, workflow.layout?.input)} as const;`,
    `const outputSchema = ${schemaSource(workflow.output, workflow.layout?.output)} as const;`,
    "",
    "export default defineWorkflow({",
    `  id: ${json(workflow.slug)},`,
    `  description: ${json(workflow.goal)},`,
    ...(workflow.instructions?.trim() ? [`  policy: ${json(workflow.instructions)},`] : []),
    "  input,",
    "  output: output.json({ schema: outputSchema }),",
    `  model: ${json(workflow.models.default)},`,
    ...(workflow.models.planner === undefined ? [] : [`  planner: ${json(workflow.models.planner)},`]),
    "});",
    "",
  ].join("\n");
}

export function renderWorkflowOutputTypes(slug: string, schema: WorkflowSchema, order?: WorkflowFieldOrder): string {
  return [
    'import "@little-stack/littledb";',
    "",
    `export type WorkflowRunOutput = ${schemaType(schema, order)};`,
    "",
    'declare module "@little-stack/littledb" {',
    "  interface HostedWorkflowOutputs {",
    `    readonly ${JSON.stringify(slug)}: WorkflowRunOutput;`,
    "  }",
    "}",
    "",
  ].join("\n");
}

// The output type describes JSON values the schema admits. Runtime constraints such as string
// length and integer bounds stay on the schema used by the workflow.
function schemaType(schema: WorkflowSchema, order?: WorkflowFieldOrder, pointer = ""): string {
  if (schema === true) return "unknown";
  if (schema === false) return "never";
  if (schema.const !== undefined) return literalType(schema.const);
  if (schema.enum !== undefined) return union(schema.enum.map(literalType));
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) {
    const branchPointer = pointerAt(pointer, schema.anyOf === undefined ? "oneOf" : "anyOf");
    return union(branches.map((branch, index) => schemaType(branch, order, pointerAt(branchPointer, index))));
  }
  if (Array.isArray(schema.type)) {
    return union(schema.type.map(type => schemaType({ ...schema, type }, order, pointer)));
  }
  switch (schema.type) {
    case "string":
    case "boolean":
    case "null":
      return schema.type;
    case "number":
    case "integer":
      return "number";
    case "array":
      return `Array<${schema.items === undefined || Array.isArray(schema.items) ? "unknown" : schemaType(schema.items, order, pointerAt(pointer, "items"))}>`;
    case "object": {
      const properties = fieldOrder(schema.properties ?? {}, order?.[pointer]).map(([name, field]) => {
        const fieldPointer = pointerAt(pointerAt(pointer, "properties"), name);
        return `${JSON.stringify(name)}${schema.required?.includes(name) ? "" : "?"}: ${schemaType(field, order, fieldPointer)}`;
      });
      if (properties.length === 0 && schema.additionalProperties === false) return "Record<string, never>";
      const fields = properties.length === 0 ? undefined : `{ ${properties.join("; ")} }`;
      if (schema.additionalProperties === false) return fields!;
      const extra = typeof schema.additionalProperties === "object" && fields === undefined
        ? schemaType(schema.additionalProperties, order, pointerAt(pointer, "additionalProperties"))
        : "unknown";
      return fields === undefined ? `Record<string, ${extra}>` : `${fields} & Record<string, ${extra}>`;
    }
    default:
      return "unknown";
  }
}

function literalType(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(literalType).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${literalType(item)}`).join("; ")} }`;
  }
  return "unknown";
}

function union(types: readonly string[]): string {
  return types.length > 0 ? [...new Set(types)].join(" | ") : "never";
}
