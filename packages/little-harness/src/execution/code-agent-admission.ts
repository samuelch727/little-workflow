import * as contract from "../harness-contract-v1/harness.js";
import { checkedReasoning } from "../reasoning.js";
import type { CodeSchema, CodeSpawnDeclarations } from "../reviewer-code-contract.js";
import type { AgentEffort, AgentOutputSpec, AgentSpec } from "../sub-agents/contract.js";
import { codeSnapshotError } from "./code-snapshot.js";

export function distinctCodeNames(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    codeSnapshotError(`Expected distinct names at ${path}.`);
  return value.map((name) => contract.text(name, path, 128));
}

export function admitCodeAgentOutput(value: unknown, compileSchema: (schema: CodeSchema) => unknown): AgentOutputSpec {
  const path = "/code/agent/output";
  const raw = contract.object(value, path, ["mode", "name", "description", "schema", "values"]);
  const metadata = {
    ...(raw.name === undefined ? {} : { name: contract.text(raw.name, path) }),
    ...(raw.description === undefined ? {} : { description: contract.text(raw.description, path) }),
  };
  if (raw.mode === "choice" && !Object.hasOwn(raw, "schema")) {
    if (!Array.isArray(raw.values) || raw.values.length === 0 || new Set(raw.values).size !== raw.values.length)
      codeSnapshotError("A code agent choice output requires distinct string values.");
    const values = raw.values.map((item) => contract.text(item, path));
    return { mode: "choice", values: [values[0]!, ...values.slice(1)], ...metadata };
  }
  if (!Object.hasOwn(raw, "values")) {
    if (!Object.hasOwn(raw, "schema")) {
      if (raw.mode === "text" || raw.mode === "json") return { mode: raw.mode, ...metadata };
    } else if (raw.mode === "object" || raw.mode === "array" || raw.mode === "json") {
      const schema = typeof raw.schema === "boolean" ? raw.schema : contract.object(raw.schema, path) as CodeSchema;
      if (typeof schema !== "boolean" && typeof compileSchema(schema) !== "function")
        codeSnapshotError("The code agent schema compiler must return a validator.");
      return { mode: raw.mode, schema, ...metadata };
    }
  }
  return codeSnapshotError("Invalid code agent output mode or fields.");
}

export function admitCodeAgentEffort(value: unknown): AgentEffort {
  if (typeof value === "object") contract.object(value, "/code/agent/effort", ["custom"]);
  return checkedReasoning(value as AgentEffort);
}

export function admitCodeAgentSpec(
  value: unknown,
  compileSchema: (schema: CodeSchema) => unknown,
): AgentSpec {
  const path = "/code/agent";
  const raw = contract.object(value, path, ["instructions", "description", "tools", "model", "effort", "output", "spawns"]);
  if (raw.spawns !== undefined && distinctCodeNames(raw.spawns, path).length !== 0)
    codeSnapshotError("A depth-one code agent cannot spawn another agent.");
  return {
    instructions: contract.text(raw.instructions, path),
    ...(raw.description === undefined ? {} : { description: contract.text(raw.description, path) }),
    ...(raw.tools === undefined ? {} : { tools: distinctCodeNames(raw.tools, path) }),
    ...(raw.model === undefined ? {} : { model: contract.text(raw.model, path, 256) }),
    ...(raw.effort === undefined ? {} : { effort: admitCodeAgentEffort(raw.effort) }),
    ...(raw.output === undefined ? {} : { output: admitCodeAgentOutput(raw.output, compileSchema) }),
    ...(raw.spawns === undefined ? {} : { spawns: [] }),
  };
}

export function admitCodeSpawnDeclarations(
  raw: Record<string, unknown>,
  agents: Readonly<Record<string, AgentSpec>>,
  calls: readonly string[],
): CodeSpawnDeclarations {
  const spawns = raw.spawns === undefined ? undefined : distinctCodeNames(raw.spawns, "/code/spawns");
  for (const name of spawns ?? []) {
    if (!Object.hasOwn(agents, name)) codeSnapshotError("Code spawns must name a declared agent.");
    if (agents[name]?.tools?.some((tool) => !calls.includes(tool)))
      codeSnapshotError("Code agent tools must be within the entry's calls.");
  }
  const spawnsInline = raw.spawnsInline;
  if (spawnsInline !== undefined && typeof spawnsInline !== "boolean")
    codeSnapshotError("Code spawnsInline must be a boolean.");
  return {
    ...(spawns === undefined ? {} : { spawns }),
    ...(spawnsInline === undefined ? {} : { spawnsInline }),
  };
}
