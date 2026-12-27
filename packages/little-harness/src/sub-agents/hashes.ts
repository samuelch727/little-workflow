import { sha256Digest } from "../events/durability.js";
import { json, type Digest } from "../json-value.js";
import type { AgentOutputSpec, AgentSpec, ResolvedAgentRun } from "./contract.js";

function wireHash(value: unknown): Digest {
  // Use the Harness JSON boundary to check data and UTF-8, then the journal's canonical key ordering.
  return sha256Digest(json(value)) as Digest;
}

function sortedTools(tools: readonly string[]): string[] {
  return [...new Set(tools)].sort();
}

function normalizeOutput(output: AgentOutputSpec = { mode: "text" }): AgentOutputSpec {
  const metadata = {
    ...(output.name === undefined ? {} : { name: output.name }),
    ...(output.description === undefined ? {} : { description: output.description }),
  };

  switch (output.mode) {
    case "text":
      return { mode: "text", ...metadata };
    case "object":
    case "array":
      return { mode: output.mode, schema: output.schema, ...metadata };
    case "json":
      return { mode: "json", ...(output.schema === undefined ? {} : { schema: output.schema }), ...metadata };
    case "choice":
      return { mode: "choice", values: output.values, ...metadata };
  }
}

/** Groups admitted definitions by instructions, declared tools and output before call overrides. */
export function specHash(spec: AgentSpec): Digest {
  return wireHash({
    v: "lh.agent-spec.v1",
    instructions: spec.instructions,
    tools: sortedTools(spec.tools ?? []),
    output: normalizeOutput(spec.output),
  });
}

/** Returns the position index, the resolved request hash compared at that index, and the full key. */
export function journalKey(
  run: ResolvedAgentRun,
  invocation: { scopeBinding: string; parentExecutionId: string; invocationId: string },
): { positionKey: Digest; requestHash: Digest; journalKey: Digest } {
  const positionKey = wireHash({
    v: "lh.agent-position.v1",
    scopeBinding: invocation.scopeBinding,
    parentExecutionId: invocation.parentExecutionId,
    invocationId: invocation.invocationId,
    door: run.callSite.door,
    code: null, // A field of the format's first keys. Without it, saved keys would no longer match.
    call: run.callSite.call,
  });
  const requestHash = wireHash({
    v: "lh.agent-request.v1",
    kind: run.kind,
    agent: run.agent,
    specHash: run.specHash,
    instructions: run.instructions,
    prompt: run.prompt,
    tools: sortedTools(run.tools),
    output: normalizeOutput(run.output),
    model: run.model,
    effort: run.effort,
    budgetUsd: run.budgetUsd,
    label: run.label ?? null,
    phase: run.phase ?? null,
  });
  return {
    positionKey,
    requestHash,
    journalKey: wireHash({ v: "lh.agent-journal.v1", positionKey, requestHash }),
  };
}
