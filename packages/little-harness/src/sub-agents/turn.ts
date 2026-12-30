import { AsyncLocalStorage } from "node:async_hooks";
import type { LanguageModel, PrepareStepFunction, ToolExecutionOptions, ToolSet } from "ai";
import { HarnessInputError } from "../errors.js";
import { sha256Digest } from "../events/durability.js";
import { inheritTurnToolBudget } from "../execution/tool-budget.js";
import type { HarnessTurnLimits } from "../execution/turn-limits.js";
import { json, type Digest, type Json } from "../json-value.js";
import { withToolResultReader } from "../runtime/tool-result-reader.js";
import { wrapToolsWithHarnessContext } from "../runtime/tools.js";
import { captureTraceContent } from "../trace/content.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type { HarnessToolExecutionContext, ResolvedHarnessConfig } from "../types.js";
import type { AgentGenerateRequest, AgentModelInfo, AgentRunRequest, AgentRunResult, Agents, AgentSpec, AgentToolCallResult, AgentUsage, ResolvedAgentRun } from "./contract.js";
import {
  AGENT_TOOL, concreteModel, defaultModelEfforts, defaultModelSupports, generateSchema, runSchema,
  unadmitted, validateOutput, type AgentModelBinding,
} from "./definitions.js";
import { journalKey, specHash } from "./hashes.js";
import type { AgentJournal, AgentTerminalEvent } from "./journal.js";
import { AgentBoundaryError, availableAgentBudget, budgetStopped, childModel, type SharedAgentBudget } from "./meter.js";
import { IN_PROCESS_RUNNER_ID, inProcessAgentRunner } from "./runner.js";
import { createChildToolDispatch, type AgentToolEvent } from "./tool-dispatch.js";

const hash = (value: unknown) => sha256Digest(json(value)) as Digest;
export const agentToolStartId = (sessionId: string, occurrence: string) => `evt_${hash([sessionId, occurrence, "tool-start"]).slice(7)}`;
type Model = Exclude<LanguageModel, string>;
type Outcome = Omit<Extract<AgentRunResult<Json>, { status: "ok" }>, "usage" | "trace"> |
  Omit<Extract<AgentRunResult<Json>, { status: "stopped" }>, "usage" | "trace"> |
  Omit<Extract<AgentRunResult<Json>, { status: "error" }>, "usage" | "trace">;

export type AgentContinuationPin = {
  readonly toolCallId: string;
  readonly invocationId: string;
  readonly originRunId: string;
  readonly stepId: string;
  readonly tools: readonly string[] | null;
  readonly inherited?: { readonly id: string; readonly provider: string };
};
type StepGrant = { model: Model | undefined; tools: ReadonlySet<string> | undefined };
export type AgentToolInvocation<T> = {
  name: string;
  invocationId: string | undefined;
  replaying: boolean;
  toolCallId: string | undefined;
  stepId: string | undefined;
  signal: AbortSignal | undefined;
  context: HarnessToolExecutionContext<T>;
};

export type AgentTurnOptions<T> = {
  config: ResolvedHarnessConfig<ToolSet, T>;
  model: LanguageModel;
  tools: ToolSet;
  activeTools: readonly string[] | undefined;
  limits: HarnessTurnLimits | undefined;
  budget: SharedAgentBudget | undefined;
  journal: AgentJournal | undefined;
  sessionId: string;
  turnId: string;
  runId: string;
  parentEventId: string;
  continuationPins?: readonly AgentContinuationPin[] | undefined;
  trace: ResolvedHarnessTraceOptions;
  beforeInvocation(): Promise<void>;
  emit(event: AgentTerminalEvent): Promise<void>;
  emitTool(event: AgentToolEvent): Promise<void>;
  checkMemoryTool?: ((run: () => PromiseLike<unknown> | unknown) => Promise<unknown>) | undefined;
};

export function createAgentTurn<T>(options: AgentTurnOptions<T>) {
  const stepModels = new Map<number, LanguageModel>();
  const stepGrants = new Map<string, StepGrant>();
  const seenUsage = new Map<string, AgentUsage>();
  const pins = new Map<string, AgentContinuationPin>();
  const inherit = concreteModel(options.model) ? options.model : undefined;

  return {
    trackPrepare(prepare: PrepareStepFunction<any> | undefined): PrepareStepFunction<any> | undefined {
      if (!prepare) return undefined;
      return async input => {
        const result = await prepare(input);
        if (result?.model !== undefined) stepModels.set(input.stepNumber, result.model);
        return result;
      };
    },
    trackStep(stepId: string, event: {
      stepNumber: number; provider: string; modelId: string; activeTools: readonly string[] | undefined;
    }) {
      const actual = stepModels.get(event.stepNumber) ?? inherit;
      stepGrants.set(stepId, {
        model: concreteModel(actual) && actual.provider === event.provider && actual.modelId === event.modelId ? actual : undefined,
        tools: event.activeTools === undefined ? undefined : new Set(event.activeTools),
      });
    },
    invocation(input: AgentToolInvocation<T>) {
      const rerun = input.stepId === "rerun";
      const pin = rerun ? options.continuationPins?.find(entry => entry.toolCallId === input.toolCallId) : undefined;
      const invocationId = rerun ? pin?.invocationId : input.invocationId;
      const step = input.stepId === undefined ? undefined : stepGrants.get(input.stepId);
      const grant = pin === undefined ? step : {
        tools: pin.tools === null ? undefined : new Set(pin.tools),
        model: inherit?.modelId === pin.inherited?.id && inherit?.provider === pin.inherited?.provider ? inherit : undefined,
      };
      const parent = { kind: "harness" as const, sessionId: options.sessionId, turnId: options.turnId,
        ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
        ...(input.stepId === undefined ? {} : { stepId: pin?.stepId ?? input.stepId }) };
      const door = isAgentTool(options.tools[input.name]) ? "agent_tool" : "developer";
      const active = options.activeTools === undefined ? undefined : new Set(options.activeTools);
      if (!Object.hasOwn(options.tools, input.name) || active && !active.has(input.name) ||
          step?.tools && !step.tools.has(input.name)) return undefined;
      const allowed = Object.fromEntries(Object.entries(options.tools).filter(([name, tool]) =>
        (active === undefined || active.has(name)) && (grant?.tools === undefined || grant.tools.has(name)) &&
        tool.execute !== undefined && tool.type !== "provider" &&
        (tool.needsApproval === undefined || tool.needsApproval === false) && !isAgentTool(tool)));
      const binding = {
        scopeBinding: hash([options.sessionId, input.name, IN_PROCESS_RUNNER_ID]),
        parentExecutionId: pin?.originRunId ?? options.runId,
        invocationId: invocationId ?? "",
      };
      const invocationKey = hash({ ...binding, door });
      const journal = invocationId && (!rerun || !input.context.connector) ? options.journal : undefined;
      const local = new AbortController();
      const signal = input.signal === undefined ? local.signal : AbortSignal.any([input.signal, local.signal]);
      const branches = new AsyncLocalStorage<Branch>();
      const root: Branch = { path: "", next: 0, phase: undefined };
      const used = new Set<string>();
      const pending = new Set<Promise<unknown>>();
      const parentEventId = invocationId === undefined
        ? options.parentEventId : agentToolStartId(options.sessionId, invocationId);
      const childContext: HarnessToolExecutionContext<T> = {
        ...inheritTurnToolBudget(input.context),
        session: input.context.session,
        files: input.context.files,
        artifacts: input.context.artifacts,
        extraBody: input.context.extraBody,
        refreshParams: input.context.refreshParams,
        refreshedToolContext: input.context.refreshedToolContext,
        connector: input.context.connector,
        abortSignal: signal,
        beforeInvocation: assertCurrent,
        turnToolGate: input.context.turnToolGate,
        emitStepTool: input.context.emitStepTool,
        ...(input.context.toolResultSpooling === undefined ? {} : { toolResultSpooling: input.context.toolResultSpooling }),
      };
      async function assertCurrent() {
        signal.throwIfAborted();
        try { await options.beforeInvocation(); }
        catch (error) {
          signal.throwIfAborted();
          throw new AgentBoundaryError("authority_lost", true);
        }
        signal.throwIfAborted();
      }

      function nextPosition() {
        const branch = branches.getStore() ?? root;
        const call = `${branch.path}c${branch.next++}`;
        used.add(call);
        return { call, phase: branch.phase };
      }

      function track<R>(effect: Promise<R>): Promise<R> {
        pending.add(effect);
        void effect.then(() => pending.delete(effect), () => pending.delete(effect));
        return effect;
      }

      const unavailable = (detail: string) => unadmitted("unavailable", detail);
      function stopped(): AgentRunResult<never> {
        return { status: "stopped", reason: "cancelled", trace: `diagnostic_${crypto.randomUUID()}`, usage: emptyUsage() };
      }
      function classify(error: unknown): Outcome {
        if (signal.aborted) return { status: "stopped", reason: "cancelled" };
        if (budgetStopped(error)) return { status: "stopped", reason: "budget" };
        if (error instanceof AgentBoundaryError) {
          if (error.detail === "provider_refused") return { status: "error", reason: "refused" };
          return { status: "error", reason: error.denied ? "not_allowed" : "unavailable", detail: error.detail };
        }
        return { status: "error", reason: "unavailable", detail: "agent_dispatch_unavailable" };
      }

      async function run(kind: "run" | "generate", raw: AgentRunRequest | AgentGenerateRequest, position: ReturnType<typeof nextPosition>): Promise<AgentRunResult<Json>> {
        if (!journal) return unavailable("journal_unavailable");
        let data: Json;
        try { data = json(raw); }
        catch { return unadmitted("not_allowed", "invalid_request"); }
        try {
          await assertCurrent();
          let resolved: ReturnType<typeof resolveRequest>;
          try {
            resolved = resolveRequest({
              kind, data, parent, allowed, door, ...position,
              definitions: options.config.subAgents,
              models: options.config.models,
              inherit: grant ? grant.model : input.stepId === undefined ? inherit : undefined,
            });
          } catch (error) {
            const key = positionKey(binding, door, position.call);
            const refusal = error instanceof AgentBoundaryError
              ? unadmitted(error.denied ? "not_allowed" : "unavailable", error.detail)
              : unadmitted("not_allowed", "invalid_request");
            const entry = await journal.reserve(invocationKey, key, position.call, hash([kind, data]));
            if (entry.status === "diverged") return unavailable("journal_diverged");
            if (entry.status === "pending") return unavailable("journal_pending");
            if (entry.status === "completed") {
              await assertCurrent();
              return entry.completion.value as AgentRunResult<Json>;
            }
            await assertCurrent();
            await journal.commit(invocationKey, key, { value: json(refusal) });
            await assertCurrent();
            return refusal;
          }

          const { run, model } = resolved;
          // Added after the requested tools are checked: a child reads long results like its parent.
          const granted = withToolResultReader(Object.fromEntries(run.tools.map(name => [name, allowed[name]!])), childContext);
          const runner = inProcessAgentRunner(granted);
          const execution = { ...run, tools: Object.keys(granted) };
          const key = journalKey(execution, binding);
          execution.runId = `agent_${key.journalKey.slice(7)}`;
          const entry = await journal.reserve(invocationKey, key.positionKey, position.call, key.requestHash);
          if (entry.status === "diverged") return unavailable("journal_diverged");
          if (entry.status === "pending") return unavailable("journal_pending");
          if (entry.status === "completed") {
            await assertCurrent();
            const value = entry.completion.value as AgentRunResult<Json>;
            await journal.project(invocationKey, key.positionKey, options.emit);
            await assertCurrent();
            seenUsage.set(execution.runId, value.usage);
            return value;
          }

          const started = performance.now();
          const usage = emptyUsage();
          const toolsUsed = new Set<string>();
          let toolFailure: AgentBoundaryError | undefined;
          const assertDispatch = async () => {
            await assertCurrent();
            if (toolFailure) throw toolFailure;
          };
          let childTools: ToolSet | undefined;
          const getTools = () => {
            if (childTools !== undefined) return childTools;
            const guarded = Object.fromEntries(execution.tools.map(name => {
              const selected = granted[name]!;
              const execute = async (args: unknown, request: ToolExecutionOptions<unknown>) => {
                // The gate may have queued us behind another tool. Recheck the live grant
                // after acquiring the slot, immediately before handing control to the tool.
                await assertDispatch();
                request.abortSignal?.throwIfAborted();
                usage.toolCalls++;
                toolsUsed.add(name);
                return selected.execute!(args, request);
              };
              return [name, { ...selected, execute } as typeof selected];
            }));
            return childTools = wrapToolsWithHarnessContext(
              guarded, childContext, undefined, undefined, { get: invocationId => ({ invocationId }) },
              assertCurrent, options.checkMemoryTool,
            );
          };
          const dispatchTool = createChildToolDispatch({
            journal, invocationKey, positionKey: key.positionKey, runId: execution.runId,
            parentExecutionId: binding.parentExecutionId, parentEventId, stepId: parent.stepId,
            tools: execution.tools, files: input.context.files, trace: options.trace, signal,
            assertCurrent: assertDispatch, emit: options.emitTool, getTools,
            toolGateTrace: childContext.turnToolGate?.trace,
          });
          const callTool = async (name: string, args: Json, sourceCallId: string): Promise<AgentToolCallResult> => {
            try {
              return await dispatchTool({ name, args, sourceCallId, modelAttempt: usage.modelCalls - 1 });
            } catch (error) {
              toolFailure ??= error instanceof AgentBoundaryError ? error : new AgentBoundaryError("tool_unavailable");
              return { status: "error", reason: toolFailure.denied ? "denied" : "unavailable" };
            }
          };

          let outcome: Outcome;
          try {
            const { repairAttempts: _zero, ...result } = await runner.run(execution, {
              signal, assertCurrent: assertDispatch, callTool,
              model: childModel({ model, run: execution, limits: options.limits, budget: options.budget, usage, signal, assertCurrent: assertDispatch }),
            });
            outcome = result;
          } catch (error) {
            outcome = classify(error);
          }

          const authorizeTerminal = async () => {
            try {
              await assertCurrent();
              return true;
            } catch (error) {
              outcome = classify(error);
              return false;
            }
          };
          const capture = async (value: Json, label: string, enabled: boolean) => {
            if (!enabled) return { captured: false };
            try { return await captureTraceContent({
              value, label, metadataKey: label, files: input.context.files, traceOptions: options.trace,
            }); } catch { return { captured: false }; }
          };
          const captureAllowed = await authorizeTerminal();
          const instructions = await capture(execution.instructions, "sub_agent_instructions", captureAllowed && options.trace.content.captureModelMessages);
          const resultContent = outcome.status === "ok" ? await capture(
            outcome.output, "sub_agent_result", captureAllowed && options.trace.content.captureToolOutputs,
          ) : undefined;
          const commitAllowed = await authorizeTerminal();
          usage.durationMs = performance.now() - started;
          const trace = `evt_${execution.runId.slice(6)}`;
          const result = { ...outcome, usage, trace } as AgentRunResult<Json>;
          const event = terminalEvent(execution, parentEventId, parent.stepId, trace, result, toolsUsed,
            commitAllowed ? instructions : { captured: false }, commitAllowed ? resultContent : undefined);
          await journal.commit(invocationKey, key.positionKey, { value: json(result), event });
          await journal.project(invocationKey, key.positionKey, options.emit);
          seenUsage.set(execution.runId, usage);
          if (result.status !== "stopped" || result.reason !== "cancelled") await assertCurrent();
          return result;
        } catch (error) {
          if (signal.aborted) return stopped();
          if (error instanceof AgentBoundaryError && error.denied) return unadmitted("not_allowed", error.detail);
          return unavailable("journal_or_authority_unavailable");
        }
      }

      async function observe<R>(kind: string, position: string, value: () => Promise<R>, shape: Json = null): Promise<R> {
        if (!journal) throw new HarnessInputError("Sub-agent journal unavailable.");
        await assertCurrent();
        const key = positionKey(binding, door, position);
        const entry = await journal.reserve(invocationKey, key, position, hash([kind, shape]));
        if (entry.status === "diverged" || entry.status === "pending") {
          throw new HarnessInputError(`Sub-agent journal ${entry.status}.`);
        }
        if (entry.status === "completed") {
          if (kind === "budget") await value();
          if (kind === "models" && hash(await value()) !== hash(entry.completion.value)) {
            throw new HarnessInputError("The recorded sub-agent model catalog is no longer authorized.");
          }
          await assertCurrent();
          return entry.completion.value as R;
        }
        const observation = await value();
        await assertCurrent();
        await journal.commit(invocationKey, key, { value: json(observation) });
        await assertCurrent();
        return observation;
      }

      const agents: Agents = {
        run: <R>(request: AgentRunRequest) => track(run("run", request, nextPosition())) as Promise<AgentRunResult<R>>,
        generate: <R>(request: AgentGenerateRequest) => track(run("generate", request, nextPosition())) as Promise<AgentRunResult<R>>,
        phase(name) {
          if (typeof json(name) !== "string") throw new HarnessInputError("A sub-agent phase must be a string.");
          (branches.getStore() ?? root).phase = name;
        },
        budget: () => track(observe("budget", nextPosition().call, () =>
          availableAgentBudget(options.limits, options.budget, signal), options.limits?.maxCostUsd ?? null)),
        models: () => track(observe("models", nextPosition().call, async () =>
          catalog(options.config.models, grant ? grant.model : inherit))),
        parallel(items, each, settings) {
          const { call, phase } = nextPosition();
          const values = [...items];
          const concurrency = settings?.concurrency ?? (values.length || 1);
          if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
            return Promise.reject(new HarnessInputError("Sub-agent parallel concurrency must be a positive integer."));
          }
          return track((async () => {
            await observe("parallel", call, async () => null, values.length);
            const results: Awaited<ReturnType<typeof each>>[] = [];
            let next = 0;
            let failed = false;
            let failure: unknown;
            const worker = async () => {
              while (!failed && next < values.length) {
                const index = next++;
                try {
                  await assertCurrent();
                  results[index] = await branches.run({ path: `${call}/i${index}/`, next: 0, phase },
                    () => each(values[index]!, index));
                } catch (error) {
                  if (!failed) { failed = true; failure = error; }
                }
              }
            };
            await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
            if (failed) throw failure;
            return results;
          })());
        },
      };
      return {
        agents,
        async finish(success: boolean) {
          local.abort();
          await Promise.allSettled([...pending]);
          if (!success || !journal) return;
          if (used.size > 0 || input.replaying || pin !== undefined) await journal.seal(invocationKey, used);
          // An approval can park the tool before its first agent call. Save the launch grant
          // for that continuation even when there is no child journal entry to seal.
          if (input.toolCallId !== undefined && invocationId !== undefined && parent.stepId !== undefined &&
              input.context.connector === undefined) {
            const inherited = grant?.model;
            pins.set(input.toolCallId, pin ?? {
              toolCallId: input.toolCallId, originRunId: options.runId, invocationId, stepId: parent.stepId,
              tools: Object.keys(allowed).sort(),
              ...(inherited === undefined ? {} : { inherited: { id: inherited.modelId, provider: inherited.provider } }),
            });
          }
        },
      };
    },
    pins(toolCallIds: readonly string[]) {
      return toolCallIds.flatMap(id => pins.get(id) ?? []);
    },
    usage() {
      return seenUsage.size === 0 ? undefined : [...seenUsage.values()].reduce(addUsage, emptyUsage());
    },
  };
}

type Branch = { path: string; next: number; phase: string | undefined };
function isAgentTool(t: unknown): boolean {
  return typeof t === "object" && t !== null && AGENT_TOOL in t;
}
function positionKey(binding: { scopeBinding: string; parentExecutionId: string; invocationId: string }, door: string, call: string) {
  return hash({ v: "lh.agent-position.v1", ...binding, door, code: null, call });
}

function resolveRequest(input: {
  kind: "run" | "generate"; data: Json; parent: ResolvedAgentRun["parent"]; door: "developer" | "agent_tool";
  call: string; phase: string | undefined; definitions: ReadonlyMap<string, import("./contract.js").NamedAgent> | undefined;
  models: ReadonlyMap<string, AgentModelBinding> | undefined; inherit: Model | undefined; allowed: ToolSet;
}): { run: ResolvedAgentRun; model: Model } {
  const { kind, data, definitions, models, inherit, allowed } = input;
  const request = (kind === "run" ? runSchema.parse(data) : generateSchema.parse(data)) as AgentRunRequest | AgentGenerateRequest;
  const spec: AgentSpec = "agent" in request ? (() => {
    if (typeof request.agent !== "string" && !("name" in request.agent)) return request.agent;
    const registered = definitions?.get(typeof request.agent === "string" ? request.agent : request.agent.name);
    if (!registered || (typeof request.agent !== "string" && hash(request.agent) !== hash(registered))) {
      throw new AgentBoundaryError("agent_not_installed", true);
    }
    return registered;
  })() : { instructions: request.system ?? "" };

  if (spec.spawns?.length) throw new AgentBoundaryError("nested_agent_denied", true);
  const declared = [...new Set(spec.tools ?? [])].sort();
  const narrowed = "tools" in request && request.tools !== undefined ? [...new Set(request.tools)].sort() : declared;
  if (declared.some(tool => !Object.hasOwn(allowed, tool)) || narrowed.some(tool => !declared.includes(tool))) {
    throw new AgentBoundaryError("tool_denied", true);
  }
  const selection = request.model ?? spec.model ?? "inherit";
  const selectedBy = request.model !== undefined ? "call" : "agent";
  const role = selection === "inherit" ? undefined : models?.get(selection);
  const inheritedBinding = inherit === undefined ? undefined :
    [...(models?.values() ?? [])].find(candidate => candidate.model === inherit) ?? { model: inherit };
  const binding = selection === "inherit" ? inheritedBinding : role ??
    [...(models?.values() ?? [])].find(candidate => candidate.model.modelId === selection) ??
    (inherit?.modelId === selection ? inheritedBinding : undefined);
  if (!binding) throw new AgentBoundaryError(selection === "inherit" ? "inherit_unavailable" : "model_denied", selection !== "inherit");
  const id = binding.model.modelId;
  const bindingHash = hash({
    v: "lh.agent-model-binding.v1", id, provider: binding.model.provider, revision: binding.revision ?? null,
  });
  const model: ResolvedAgentRun["model"] = role
    ? { id, bindingHash, from: "role", role: selection, selectedBy }
    : { id, bindingHash, from: selection === "inherit" ? "inherit" : selectedBy };
  const effort = { level: request.effort ?? spec.effort ?? "default",
    from: request.effort !== undefined ? "call" as const : spec.effort !== undefined ? "agent" as const : "default" as const };
  if (!(binding.efforts ?? defaultModelEfforts).some(level => hash(level) === hash(effort.level))) {
    throw new AgentBoundaryError("effort_denied", true);
  }
  const output = request.output ?? spec.output ?? { mode: "text" };
  validateOutput(output);
  const supports = binding.supports ?? defaultModelSupports;
  if ((narrowed.length > 0 && !supports.tools) || (output.mode !== "text" && !supports.structuredOutput)) {
    throw new AgentBoundaryError("model_capability_denied", true);
  }
  const digest = specHash(spec);
  const run: ResolvedAgentRun = {
    runId: "", parent: input.parent, depth: 1, callSite: { door: input.door, call: input.call },
    specHash: digest, instructions: spec.instructions, tools: narrowed, output, model, effort,
    prompt: request.prompt, budgetUsd: request.budget?.usd ?? null,
    ...(request.label === undefined ? {} : { label: request.label }),
    ...(input.phase === undefined ? {} : { phase: input.phase }),
    ...(kind === "generate" ? { kind, agent: { generate: true } } :
      { kind, agent: "name" in spec ? { name: spec.name as string } : { inline: digest } }),
  };
  return { run, model: binding.model };
}

function catalog(models: ReadonlyMap<string, AgentModelBinding> | undefined, inherit: Model | undefined): AgentModelInfo[] {
  const catalog = new Map<string, AgentModelInfo>();
  function add(binding: AgentModelBinding, role?: string) {
    const id = binding.model.modelId;
    const previous = catalog.get(id);
    if (previous) {
      if (role !== undefined) catalog.set(id, { ...previous, roles: [...previous.roles, role].sort() });
      return;
    }
    catalog.set(id, {
      id, roles: role === undefined ? [] : [role],
      efforts: structuredClone(binding.efforts ?? defaultModelEfforts),
      supports: { ...(binding.supports ?? defaultModelSupports) },
    });
  }
  for (const [role, binding] of models ?? []) add(binding, role);
  if (inherit !== undefined) add({ model: inherit });
  return [...catalog.keys()].sort().map(id => catalog.get(id)!);
}

function emptyUsage(): AgentUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 0, durationMs: 0 };
}
function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
    modelCalls: a.modelCalls + b.modelCalls, toolCalls: a.toolCalls + b.toolCalls, durationMs: a.durationMs + b.durationMs,
  };
}

function terminalEvent(
  run: ResolvedAgentRun, parentEventId: string, stepId: string | undefined, trace: string, result: AgentRunResult,
  toolsUsed: ReadonlySet<string>, instructions: unknown, resultContent: unknown,
): AgentTerminalEvent {
  const outputSchemaHash = run.output.mode === "choice" ? hash({ enum: run.output.values })
    : "schema" in run.output && run.output.schema !== undefined ? hash(run.output.schema) : null;
  return {
    eventId: trace, type: "harness.sub_agent.completed", occurrenceId: run.runId, parentEventId,
    ...(stepId === undefined ? {} : { stepId }),
    metadata: {
      runId: run.runId, kind: run.kind,
      agent: run.kind === "generate" ? null : "name" in run.agent ? run.agent.name : `inline:${run.specHash}`,
      specHash: run.specHash, callSite: run.callSite,
      ...(run.label === undefined ? {} : { label: run.label }),
      ...(run.phase === undefined ? {} : { phase: run.phase }),
      modelId: run.model.id, modelFrom: run.model.from,
      ...(run.model.from === "role" ? { modelRole: run.model.role, modelSelectedBy: run.model.selectedBy } : {}),
      effort: run.effort.level, effortFrom: run.effort.from, toolsGranted: run.tools, toolsUsed: [...toolsUsed].sort(),
      outputMode: run.output.mode, outputSchemaHash, repairAttempts: 0, usage: result.usage, status: result.status,
      ...(result.status === "ok" ? {} : { reason: result.reason }), instructions,
      ...(resultContent === undefined ? {} : { result: resultContent }),
    },
  };
}
