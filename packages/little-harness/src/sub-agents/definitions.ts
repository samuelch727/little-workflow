import { tool, type LanguageModel, type Tool } from "ai";
import { Ajv } from "ajv";
import { z } from "zod";
import { tryHarnessToolContext } from "../connectors/tool-context.js";
import { HarnessInputError } from "../errors.js";
import { json, type Json } from "../harness-contract-v1/harness.js";
import { checkedReasoning, reasoningLevels } from "../reasoning.js";
import type { AgentEffort, AgentModelInfo, AgentOutputSpec, AgentRunResult, AgentSpec, NamedAgent } from "./contract.js";

const name = z.string().min(1);
const names = z.array(name);
const effort = z.union([z.enum(reasoningLevels), z.strictObject({ custom: z.string().regex(/^[A-Za-z0-9-]{1,24}$/) })]);
const metadata = { name: z.string().optional(), description: z.string().optional() };
const schema = z.union([z.boolean(), z.record(z.string(), z.json())]);
const output = z.discriminatedUnion("mode", [
  z.strictObject({ ...metadata, mode: z.literal("text") }),
  z.strictObject({ ...metadata, mode: z.literal("json"), schema: schema.optional() }),
  z.strictObject({ ...metadata, mode: z.literal("object"), schema }),
  z.strictObject({ ...metadata, mode: z.literal("array"), schema }),
  z.strictObject({ ...metadata, mode: z.literal("choice"), values: z.tuple([z.string()], z.string())
    .refine(values => new Set(values).size === values.length) }),
]);
const specFields = {
  instructions: z.string(), description: z.string().optional(), tools: names.optional(),
  model: name.optional(), effort: effort.optional(), output: output.optional(), spawns: names.optional(),
};
const specSchema = z.strictObject(specFields);
const namedSchema = z.strictObject({ ...specFields, name });
const requestFields = {
  prompt: z.json(), model: name.optional(), effort: effort.optional(), output: output.optional(),
  budget: z.strictObject({ usd: z.number().nonnegative() }).optional(), label: z.string().optional(),
};
export const runSchema = z.strictObject({
  ...requestFields, agent: z.union([name, namedSchema, specSchema]), tools: names.optional(),
});
export const generateSchema = z.strictObject({ ...requestFields, system: z.string().optional() });

export function defineAgent(agentName: string, spec: AgentSpec): NamedAgent {
  const candidate = specSchema.safeParse(json(spec));
  if (!candidate.success || !name.safeParse(json(agentName)).success) {
    throw new HarnessInputError("defineAgent requires a nonempty name and a valid inert agent spec.");
  }
  const admitted = { ...candidate.data, name: agentName } as NamedAgent;
  try { validateOutput(admitted.output); }
  catch { throw new HarnessInputError("defineAgent has an invalid output schema."); }
  return freeze(admitted);
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const field of Object.values(value)) freeze(field);
    Object.freeze(value);
  }
  return value;
}

export function agentDefinitions(agents: readonly NamedAgent[] = []): ReadonlyMap<string, NamedAgent> {
  const result = new Map<string, NamedAgent>();
  for (const value of agents) {
    const candidate = namedSchema.safeParse(json(value));
    if (!candidate.success) throw new HarnessInputError("subAgents requires named agent definitions.");
    const { name: agentName, ...spec } = candidate.data;
    if (result.has(agentName)) throw new HarnessInputError("subAgents contains a duplicate name.");
    result.set(agentName, defineAgent(agentName, spec as AgentSpec));
  }
  return result;
}

export type AgentModelBinding = {
  model: Exclude<LanguageModel, string>;
  /** Host-owned, credential-free identity for the installed configuration or revision. */
  revision?: string;
  efforts?: readonly AgentEffort[];
  supports?: AgentModelInfo["supports"];
};

export type AgentModels = Readonly<Record<string, Exclude<LanguageModel, string> | AgentModelBinding>>;

export const defaultModelSupports = Object.freeze({ tools: true, structuredOutput: true });
export const defaultModelEfforts = reasoningLevels;

export function concreteModel(value: unknown): value is Exclude<LanguageModel, string> {
  return value !== null && typeof value === "object" &&
    "modelId" in value && typeof value.modelId === "string" && value.modelId.length > 0 &&
    "provider" in value && typeof value.provider === "string" && value.provider.length > 0 &&
    "doGenerate" in value && typeof value.doGenerate === "function" &&
    "doStream" in value && typeof value.doStream === "function";
}

export function modelBindings(models: AgentModels = {}): ReadonlyMap<string, AgentModelBinding> {
  const roles = new Map<string, AgentModelBinding>();
  const ids = new Map<string, AgentModelBinding>();
  for (const [role, value] of Object.entries(models)) {
    const binding = concreteModel(value) ? { model: value } : value;
    if (role === "inherit" || !role || !binding || !concreteModel(binding.model) ||
        (binding.revision !== undefined && typeof binding.revision !== "string") ||
        (binding.supports !== undefined && !z.strictObject({ tools: z.boolean(), structuredOutput: z.boolean() }).safeParse(binding.supports).success)) {
      throw new HarnessInputError("models must map nonempty roles other than inherit to concrete model bindings.");
    }
    const normalized = freezeBinding(binding);
    const previous = ids.get(binding.model.modelId);
    if (previous && (previous.model !== normalized.model || previous.revision !== normalized.revision ||
        JSON.stringify(previous.efforts) !== JSON.stringify(normalized.efforts) ||
        JSON.stringify(previous.supports) !== JSON.stringify(normalized.supports))) {
      throw new HarnessInputError("models contains conflicting bindings for an exact model ID.");
    }
    roles.set(role, previous ?? normalized);
    ids.set(binding.model.modelId, previous ?? normalized);
  }
  return roles;
}

function freezeBinding(binding: AgentModelBinding): AgentModelBinding {
  return Object.freeze({
    ...binding,
    ...(binding.efforts === undefined ? {} : { efforts: freeze(binding.efforts.map(checkedReasoning)) }),
    ...(binding.supports === undefined ? {} : { supports: Object.freeze({ ...binding.supports }) }),
  });
}

const validator = new Ajv({ strictSchema: true, strictTypes: false, ownProperties: true });

export function validateOutput(spec: AgentOutputSpec | undefined): (text: string) => ReturnType<typeof json> {
  const schema = spec && "schema" in spec ? spec.schema : undefined;
  const check = typeof schema === "object" ? validator.compile(schema) : undefined;
  // The compiled check retains its schema. Drop the reference from Ajv's global cache.
  if (typeof schema === "object") validator.removeSchema(schema);
  return (text) => {
    if (spec === undefined || spec.mode === "text") return json(text);
    if (spec.mode === "choice") {
      if (spec.values.includes(text)) return json(text);
      throw new Error("Invalid choice");
    }
    const value = json(JSON.parse(text));
    if ((spec.mode === "array" && !Array.isArray(value)) ||
        (spec.mode === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) ||
        schema === false || (check && !check(value))) throw new Error("Invalid structured output");
    return value;
  };
}

export const AGENT_TOOL = Symbol("little-harness.sub-agent-tool");
export type AgentToolOptions = {
  expose?: {
    /** Choices the parent model may send. Omit to keep model selection in code. */
    model?: readonly string[];
    /** Exact efforts the parent model may send. Omit to keep effort selection in code. */
    effort?: readonly AgentEffort[];
  };
};

/** Register the agent in subAgents and add the returned tool under an explicit tool name. */
type AgentToolInput = { prompt: Json; model?: string | undefined; effort?: AgentEffort | undefined };

export function asTool(agent: NamedAgent, options: AgentToolOptions = {}): Tool<AgentToolInput, AgentRunResult> & { [AGENT_TOOL]: true } {
  const modelChoices = options.expose?.model ?? [];
  const effortChoices = (options.expose?.effort ?? []).map(checkedReasoning);
  const inputSchema = z.strictObject({
    prompt: z.json(),
    ...(modelChoices.length === 0 ? {} : { model: z.enum(modelChoices).optional() }),
    ...(effortChoices.length === 0 ? {} : {
      effort: z.union(effortChoices.map(value => typeof value === "string"
        ? z.literal(value) : z.strictObject({ custom: z.literal(value.custom) }))).optional(),
    }),
  }) as z.ZodType<AgentToolInput>;
  return {
    ...tool({
      description: agent.description ?? `Run the ${agent.name} sub-agent.`,
      inputSchema,
      async execute(input, executeOptions): Promise<AgentRunResult> {
        const agents = tryHarnessToolContext(executeOptions)?.agents;
        if (!agents) return unadmitted("unavailable", "agent_context_unavailable");
        const parsed = inputSchema.safeParse(input);
        if (!parsed.success) return unadmitted("not_allowed", "invalid_request");
        const { prompt, model, effort } = parsed.data;
        return agents.run({ agent, prompt, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) });
      },
    }),
    [AGENT_TOOL]: true,
  };
}

export function unadmitted(reason: "not_allowed" | "unavailable", detail: string): AgentRunResult<never> {
  return {
    status: "error", reason, detail,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 0, durationMs: 0 },
    trace: `diagnostic_${crypto.randomUUID()}`,
  };
}
