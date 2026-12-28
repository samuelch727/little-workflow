import { asSchema, jsonSchema, type JSONSchema7 } from "ai";
import { SUPPORTED_JSON_SCHEMA_KEYS, validateAlphaJsonSchema } from "./lwir.js";
import { normalizeSchema } from "./schema.js";
import type { AiSdkTool } from "./tool-registry.js";

/**
 * An agent's tool as a workflow can use it, one written as code or one made in a chat.
 *
 * A workflow supports a part of JSON Schema. The tools of an agent were not written for one, so they use the rest too,
 * such as a default or a date format. The workflow gets a copy of the schema that leaves those keywords out and names
 * them in the description, for the planner. The tool's own schema still checks each call, and fills in its defaults.
 *
 * A workflow also keeps what each step returned, so it gets the JSON that the model reads when the agent calls the tool.
 */
export function workflowTool(tool: AiSdkTool): AiSdkTool {
  const { inputSchema, outputSchema, execute } = tool;
  const own = inputSchema === undefined || isSupported(inputSchema)
    ? undefined
    : asSchema(inputSchema as Parameters<typeof asSchema>[0]);
  return {
    ...tool,
    ...(own === undefined ? {} : { inputSchema: simplified(inputSchema) }),
    ...(outputSchema === undefined || isSupported(outputSchema) ? {} : { outputSchema: simplified(outputSchema) }),
    ...(execute === undefined ? {} : {
      execute: async (input: unknown, ...rest: unknown[]) => {
        const checked = await own?.validate?.(input);
        if (checked?.success === false) throw checked.error;
        const result = await execute(checked === undefined ? input : checked.value, ...rest);
        return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
      },
    }),
  };
}

export const workflowTools = (tools: Record<string, AiSdkTool>): Record<string, AiSdkTool> =>
  Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, workflowTool(tool)]));

/**
 * A schema that the agent's model wrote for a workflow of its own, in the part of JSON Schema that a workflow supports.
 * What it leaves out is in the description, where the planner and the steps read it. Throws when a workflow can't
 * express the schema.
 */
export function workflowSchema(schema: unknown): unknown {
  if (isSupported(schema)) return schema;
  const copy = simplify(schema), findings = validateAlphaJsonSchema(normalizeSchema(copy));
  if (findings.length > 0) throw new TypeError(findings.map(({ path, message }) => `${path}: ${message}`).join("; "));
  return copy;
}

function isSupported(schema: unknown): boolean {
  try {
    return validateAlphaJsonSchema(normalizeSchema(schema)).length === 0;
  } catch {
    return false;
  }
}

function simplified(schema: unknown) {
  const copy = simplify(asSchema(schema as Parameters<typeof asSchema>[0]).jsonSchema);
  // What a workflow can't express at all is left to the tool's own check.
  return jsonSchema((isSupported(copy) ? copy : { type: "object", additionalProperties: true }) as JSONSchema7);
}

function simplify(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const kept: Record<string, unknown> = {};
  const left: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (!SUPPORTED_JSON_SCHEMA_KEYS.has(key)) left.push(`${key}: ${JSON.stringify(value)}`);
    else if (key === "properties" && isRecord(value)) kept[key] = Object.fromEntries(Object.entries(value).map(([name, each]) => [name, simplify(each)]));
    else if (key === "items" || key === "additionalProperties" || key === "propertyNames") kept[key] = simplify(value);
    // Two branches that lost their difference would both match, and `oneOf` allows only one.
    else if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) kept.anyOf = value.map(simplify);
    else kept[key] = value;
  }
  if (left.length > 0) kept.description = [kept.description, `(${left.join(", ")})`].filter(Boolean).join(" ");
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
