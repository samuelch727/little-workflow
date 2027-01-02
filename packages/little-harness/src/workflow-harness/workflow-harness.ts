import { contextInputRequest, recordContextInputUsage } from "../context-policy/calibration.js";
import { compactContext, resolveContextRuntime, type ContextPolicy, type ContextCompactionHost, type ContextCompactionRuntime } from "../context-policy/index.js";
import * as defaultAiSdkModule from "ai";
import { createEventId, sha256Hex } from "../ids.js";
import {
  findModelReplay,
  findToolReplay,
  hashHarnessPrompt,
  hashHarnessToolCall,
  type DurableHarnessEvent,
} from "../events/durability.js";
import {
  createHarnessAppendIdempotencyKey,
  emitHarnessOccurrence,
} from "../events/occurrence.js";
import { toolRefsForDurableRequest } from "../execution/model-events.js";
import { turnReasoning } from "../execution/turn-reasoning.js";
import type { HarnessReasoning } from "../reasoning.js";
import type { JsonObject } from "../types.js";
import {
  WORKFLOW_HARNESS_ID,
  type WorkflowHarness,
  type WorkflowHarnessContext,
  type WorkflowHarnessDurabilitySink,
  type WorkflowHarnessResult,
  type WorkflowHarnessTask,
  type WorkflowSkillDescriptor,
  type WorkflowHarnessTraceSink,
  type WorkflowStepContext,
  type WorkflowStep,
} from "./types.js";

export type AiLoopResult = {
  readonly output?: unknown;
  readonly text?: string;
  readonly reasoning?: string;
  readonly toolCalls?: readonly {
    readonly toolName: string;
    readonly args: unknown;
    readonly toolCallId?: string;
  }[];
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cachedInputTokens?: number;
    readonly reasoningTokens?: number;
  };
};

export type AiLoopAdapter = {
  readonly generate: (options: {
    readonly model: unknown;
    readonly system?: string;
    readonly messages: readonly unknown[];
    readonly tools: Record<string, unknown>;
    readonly signal?: AbortSignal;
    readonly step: unknown;
    readonly input: unknown;
  }) => Promise<AiLoopResult>;
};

type AiSdkOutputHelper = (options?: JsonObject) => unknown;
type NormalizedUsage = Required<Pick<NonNullable<AiLoopResult["usage"]>, "inputTokens" | "outputTokens">> &
  Pick<NonNullable<AiLoopResult["usage"]>, "cachedInputTokens" | "reasoningTokens">;

export type AiSdkModuleLike = {
  readonly generateText?: (options: JsonObject) => Promise<unknown> | unknown;
  readonly streamText?: (options: JsonObject) => unknown;
  readonly jsonSchema?: (schema: unknown) => unknown;
  readonly Output?: {
    readonly text?: AiSdkOutputHelper;
    readonly object?: AiSdkOutputHelper;
    readonly array?: AiSdkOutputHelper;
    readonly choice?: AiSdkOutputHelper;
    readonly json?: AiSdkOutputHelper;
  };
};

export type CreateWorkflowHarnessOptions = {
  readonly contextPolicy?: false | ContextPolicy;
  readonly contextCompaction?: ContextCompactionHost;
  readonly aiLoop?: AiLoopAdapter;
  readonly aiSdkModule?: AiSdkModuleLike;
  readonly modelCallMaxRetries?: number;
  readonly modelCallRetryDelayMs?: number;
  readonly conversationCompaction?: Partial<{
    readonly maxChars: number;
    readonly keepRecentMessages: number;
    readonly minElideChars: number;
  }>;
};

export function createWorkflowHarness(options: CreateWorkflowHarnessOptions = {}): WorkflowHarness {
  const aiLoop = options.aiLoop ??
    aiLoopFromAiSdkModule(options.aiSdkModule ?? (defaultAiSdkModule as unknown as AiSdkModuleLike));
  const resolvedOptions: CreateWorkflowHarnessOptions = aiLoop === undefined ? options : { ...options, aiLoop };
  return {
    harnessId: WORKFLOW_HARNESS_ID,
    run: (task, ctx) => runWorkflowHarnessTask(task, ctx, resolvedOptions),
  };
}

export const workflowHarness = createWorkflowHarness();

async function runWorkflowHarnessTask(
  task: WorkflowHarnessTask,
  ctx: WorkflowHarnessContext,
  options: CreateWorkflowHarnessOptions,
): Promise<WorkflowHarnessResult> {
  if (task.kind === "execute_step") {
    return executeStep(task.step, task.stepInput, task.stepContext, ctx, options);
  }
  if (task.kind === "fix_step" || task.kind === "plan") {
    return runModelLikeTask(task, ctx, options);
  }
  assertNever(task);
}

async function executeStep(
  step: WorkflowStep,
  stepInput: unknown,
  stepContext: WorkflowStepContext,
  ctx: WorkflowHarnessContext,
  options: CreateWorkflowHarnessOptions,
): Promise<WorkflowHarnessResult> {
  await emitExecuteStep(ctx, "harness.execute_step.started", step, stepContext);
  if (step.uses === "tool.call") {
    const output = await executeToolStep(step, stepInput, stepContext, ctx);
    await emitExecuteStep(ctx, "harness.execute_step.succeeded", step, stepContext, { output });
    return { kind: "execute_step", output, artifactRefs: [] };
  }
  if (step.uses === "ai.generate") {
    const result = await runAiGenerateStep(step, stepInput, stepContext, ctx, options);
    if (result.kind === "delegate_to_default") {
      return result;
    }
    await emitExecuteStep(ctx, "harness.execute_step.succeeded", step, stepContext, { output: result.output });
    return result;
  }
  if (step.uses === "code.run") {
    const output = await executeCodeRunStep(step, stepInput, stepContext, ctx);
    await emitExecuteStep(ctx, "harness.execute_step.succeeded", step, stepContext, { output });
    return { kind: "execute_step", output, artifactRefs: [] };
  }
  if (step.uses === "decision" || step.uses === "parallel") {
    return { kind: "delegate_to_default" };
  }
  assertNever(step);
}

async function executeCodeRunStep(
  step: Extract<WorkflowStep, { uses: "code.run" }>,
  _stepInput: unknown,
  _stepContext: WorkflowStepContext,
  _ctx: WorkflowHarnessContext,
): Promise<unknown> {
  validateCodeRunSandbox(step);
  throw new Error(
    `Workflow code.run step '${step.id}' cannot safely execute code.run in the default workflow harness. ` +
      "The declared sandbox.env/fs/network deny policy requires an isolated runtime.",
  );
}

function validateCodeRunSandbox(
  step: Extract<WorkflowStep, { uses: "code.run" }>,
): void {
  const sandbox = step.with.sandbox;
  if (!isRecord(sandbox)) {
    throw new Error(`Workflow code.run step '${step.id}' requires a sandbox policy.`);
  }
  const unsupportedKeys = Object.keys(sandbox).filter((key) => key !== "network" && key !== "env" && key !== "fs");
  if (unsupportedKeys.length > 0) {
    throw new Error(
      `Workflow code.run step '${step.id}' has unsupported sandbox keys: ${unsupportedKeys.join(", ")}.`,
    );
  }
  if (sandbox.network !== "deny" && sandbox.network !== false) {
    throw new Error(`Workflow code.run step '${step.id}' only supports sandbox.network deny.`);
  }
  if (sandbox.env !== undefined && sandbox.env !== "deny" && sandbox.env !== false) {
    throw new Error(`Workflow code.run step '${step.id}' only supports sandbox.env deny.`);
  }
  if (sandbox.fs !== undefined && sandbox.fs !== "deny" && sandbox.fs !== false) {
    throw new Error(`Workflow code.run step '${step.id}' only supports sandbox.fs deny.`);
  }
}

async function executeToolStep(
  step: Extract<WorkflowStep, { uses: "tool.call" }>,
  stepInput: unknown,
  stepContext: WorkflowStepContext,
  ctx: WorkflowHarnessContext,
): Promise<unknown> {
  const toolName = step.with?.tool;
  if (typeof toolName !== "string" || toolName.length === 0) {
    throw new Error(`Workflow tool.call step '${step.id}' requires with.tool.`);
  }
  return executeScopedToolCall(
    toolName,
    stepInput,
    toolCallScopeForStepContext(stepContext),
    1,
    ctx,
    { toolExecutionContext: stepContext.toolExecutionContext },
  );
}

/**
 * Errors a tool itself raised while running (recorded as `harness.tool_call.failed`). A model-like
 * task hands these back to the model; anything else, such as a permission refusal, ends the task.
 */
const recordedToolFailures = new WeakSet<object>();

async function executeScopedToolCall(
  toolName: string,
  input: unknown,
  scope: Record<string, unknown>,
  callIndex: number,
  ctx: WorkflowHarnessContext,
  options: {
    readonly caller?: "model" | "code";
    readonly turn?: number;
    readonly toolSet?: Record<string, unknown>;
    readonly toolExecutionContext?: unknown;
  } = {},
): Promise<unknown> {
  const caller = options.caller ?? "code";
  const turn = options.turn;
  const toolSet = options.toolSet ?? ctx.tools;
  await assertToolAllowed(toolName, input, ctx);
  const tool = toolSet[toolName];
  if (!isObject(tool) || typeof tool.execute !== "function") {
    throw new Error(`Workflow tool '${toolName}' is not executable.`);
  }

  const toolCall = {
    caller,
    toolName,
    args: input,
    callIndex,
    ...(caller === "model" ? { turn: turn ?? 1 } : {}),
    scope,
  };
  const priorEvents = await ctx.durability.priorEvents?.({ runId: ctx.session.runId }) ?? [];
  const replay = findToolReplay(priorEvents as readonly DurableHarnessEvent[], toolCall);
  if (replay.kind === "completed") {
    return replay.result;
  }
  if (replay.kind === "failed") {
    const error = errorFromReplayEnvelope(replay.error);
    recordedToolFailures.add(error);
    throw error;
  }
  const callId = replay.kind === "inflight" ? replay.callId : createEventId();
  const occurrenceId = replay.kind === "inflight"
    ? findInflightToolOccurrenceId(priorEvents as readonly DurableHarnessEvent[], toolCall, callId) ?? createEventId()
    : createEventId();
  if (replay.kind === "none") {
    await emitHarnessOccurrence({
      type: "harness.tool_call.started",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.tool_call.started",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        caller,
        toolName,
        args: input,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        scope,
      },
      metadata: {
        toolName,
        toolCallId: callId,
        caller,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        scope,
      },
      ...occurrenceSinks(ctx),
    });
  }

  try {
    const executionContext = {
      ...runtimeToolExecutionContext(options.toolExecutionContext),
      runId: runtimeToolContextString(options.toolExecutionContext, "runId") ?? ctx.session.runId,
      stepPath: runtimeToolContextString(options.toolExecutionContext, "stepPath") ??
        (typeof scope.stepPath === "string" ? scope.stepPath : ""),
      attempt: runtimeToolContextNumber(options.toolExecutionContext, "attempt") ??
        (typeof scope.attempt === "number" ? scope.attempt : 1),
      signal: runtimeToolContextSignal(options.toolExecutionContext) ?? ctx.abortSignal,
      caller,
    };
    const output = await tool.execute(input, {
      ...executionContext,
      toolCallId: callId,
      messages: [],
      abortSignal: executionContext.signal,
      context: isRecord(options.toolExecutionContext) ? options.toolExecutionContext : executionContext,
    });
    const durableResult = output === undefined ? null : output;
    await emitHarnessOccurrence({
      type: "harness.tool_call.succeeded",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.tool_call.succeeded",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        caller,
        toolName,
        args: input,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        result: durableResult,
        ...(output === undefined ? { resultUndefined: true } : {}),
        scope,
      },
      metadata: {
        toolName,
        toolCallId: callId,
        caller,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        output: traceContentRef(output),
        scope,
      },
      ...occurrenceSinks(ctx),
    });
    return output;
  } catch (error) {
    await emitHarnessOccurrence({
      type: "harness.tool_call.failed",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.tool_call.failed",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        caller,
        toolName,
        args: input,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        error: errorEnvelope(error),
        scope,
      },
      metadata: {
        toolName,
        toolCallId: callId,
        caller,
        callIndex,
        ...(caller === "model" ? { turn: turn ?? 1 } : {}),
        error: errorEnvelope(error),
        scope,
      },
      ...occurrenceSinks(ctx),
    });
    if (isObject(error)) {
      recordedToolFailures.add(error);
    }
    throw error;
  }
}

async function runAiGenerateStep(
  step: Extract<WorkflowStep, { uses: "ai.generate" }>,
  stepInput: unknown,
  stepContext: WorkflowStepContext,
  ctx: WorkflowHarnessContext,
  options: CreateWorkflowHarnessOptions,
): Promise<Extract<WorkflowHarnessResult, { kind: "execute_step" }> | { readonly kind: "delegate_to_default" }> {
  const withConfig = step.with as Record<string, unknown> | undefined;
  const outputRepairNote = typeof withConfig?.outputRepairNote === "string"
    ? withConfig.outputRepairNote
    : undefined;
  // On a self-repair re-run the runtime sets `with.outputRepairNote` with the validator findings
  // and the required schema. Surface it to the model as a trailing user turn so the worker can
  // actually correct its output — without it, the re-run is a blind retry.
  let messages: { role: string; content: unknown }[] = outputRepairNote === undefined
    ? [{ role: "user", content: stepInput }]
    : [{ role: "user", content: stepInput }, { role: "user", content: outputRepairNote }];
  const model = ctx.model.model;
  // The step's own `with.system` (already resolved by the runtime) follows the worker's system.
  const system = joinSystemPrompts(
    systemWithSkills(ctx.system, ctx.skills),
    typeof withConfig?.system === "string" ? withConfig.system : undefined,
  );
  const scope = toolCallScopeForStepContext(stepContext);
  // An ai.generate step produces its output from its input in a single model call, and nothing
  // executes a tool the model calls here. Offering the workflow's tools (or bash) only invites a
  // call that ends the generation with empty output, and a custom aiLoop could re-fire a
  // side-effecting tool. Tool use in a workflow is expressed as explicit tool.call steps.
  const executableTools: Record<string, unknown> = {};
  const tools = workflowToolRefs(executableTools);
  let contextRuntime: ContextCompactionRuntime | undefined;
  let measuredInput: ReturnType<typeof contextInputRequest> | undefined;
  if (options.contextPolicy) {
    const runtime = await resolveContextRuntime({
      ...(options.contextCompaction ? { host: options.contextCompaction } : {}),
      sessionId: ctx.session.runId, runId: ctx.session.runId, fallbackScope: options,
      model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
    });
    contextRuntime = runtime;
    const facing = toAiSdkMessages({ messages, step });
    measuredInput = contextInputRequest(runtime, ctx.session.runId, { messages: facing, system, tools });
    // A direct step has only its current input/repair note: measure the real rendered
    // prompt, but never summarize either as an earlier conversation turn.
    await compactContext({ policy: { ...options.contextPolicy, summaries: false }, runtime,
      sessionId: ctx.session.runId, messages: facing as unknown as import("ai").ModelMessage[],
      system, tools, signal: ctx.abortSignal, preserveWorkflowInput: true });
  }
  const request = {
    model: ctx.model.modelId,
    system,
    messages,
    tools,
    scope,
    step,
  };
  const priorEvents = await ctx.durability.priorEvents?.({ runId: ctx.session.runId }) ?? [];
  const replay = findStrictModelReplay<AiLoopResult>(priorEvents as readonly DurableHarnessEvent[], request);
  if (replay.kind === "completed") {
    const output = replay.response.output ?? replay.response.text ?? "";
    return { kind: "execute_step", output, artifactRefs: [] };
  }
  if (options.aiLoop === undefined) {
    return { kind: "delegate_to_default" };
  }
  const callId = replay.kind === "inflight" ? replay.callId : createEventId();
  const turn = replay.kind === "inflight" ? replay.turn : 1;
  const occurrenceId = replay.kind === "inflight" && replay.occurrenceId !== undefined
    ? replay.occurrenceId
    : createEventId();

  if (replay.kind === "none") {
    await emitHarnessOccurrence({
      type: "harness.model.called",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.model.called",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        turn,
        promptHash: hashHarnessPrompt(request),
        request,
      },
      metadata: {
        stepNumber: 1,
        model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
        request: {
          promptHash: sha256Hex(JSON.stringify({ system, messages })),
          system: traceContentRef(system),
          messages: messages.map((message) => ({
            role: message.role,
            content: traceContentRef(message.content),
          })),
          tools,
        },
      },
      ...occurrenceSinks(ctx),
    });
  }

  try {
    const result = await options.aiLoop.generate({
      model,
      system,
      messages,
      tools: executableTools,
      signal: ctx.abortSignal,
      step,
      input: stepInput,
    });
    if (contextRuntime && measuredInput) await recordContextInputUsage(contextRuntime, measuredInput, result, ctx.abortSignal);
    const output = result.output ?? result.text ?? "";
    const usage = normalizeHarnessUsage(result.usage);
    const responseText = modelResponseText(result, output);
    await emitHarnessOccurrence({
      type: "harness.model.responded",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.model.responded",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        turn,
        // Model identity must ride the payload, not just the metadata: only the payload
        // is written to the durable event log, and downstream cost pricing keys off it.
        model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
        response: {
          text: responseText,
          output,
          usage,
          ...(result.toolCalls === undefined ? {} : { toolCalls: result.toolCalls }),
        },
      },
      metadata: {
        stepNumber: 1,
        model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
        text: traceContentRef(responseText),
        usage,
        ...(result.toolCalls === undefined ? {} : { toolCalls: result.toolCalls }),
      },
      ...occurrenceSinks(ctx),
    });
    return { kind: "execute_step", output, artifactRefs: [] };
  } catch (error) {
    await emitHarnessOccurrence({
      type: "harness.model.failed",
      runId: ctx.session.runId,
      appendIdempotencyKey: workflowAppendKey(
        ctx.session.runId,
        "harness.model.failed",
        occurrenceId,
      ),
      occurrenceId,
      payload: {
        callId,
        turn,
        durationMs: 0,
        error: errorEnvelope(error),
      },
      metadata: {
        stepNumber: 1,
        model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
        durationMs: 0,
        error: errorEnvelope(error),
      },
      ...occurrenceSinks(ctx),
    });
    throw error;
  }
}

async function runModelLikeTask(
  task: Exclude<WorkflowHarnessTask, { kind: "execute_step" }>,
  ctx: WorkflowHarnessContext,
  options: CreateWorkflowHarnessOptions,
): Promise<WorkflowHarnessResult> {
  const messages: unknown[] = [{ role: "user", content: modelLikeUserContent(task) }];
  const system = modelLikeSystem(task, ctx);
  const executableTools = workflowToolsForContext(ctx);
  const tools = workflowToolRefs(executableTools);
  const scope = { role: ctx.session.role };
  const taskDescriptor = { kind: task.kind };
  const maxTurns = 25;

  const contextRuntime = options.contextPolicy ? await resolveContextRuntime({
    ...(options.contextCompaction ? { host: options.contextCompaction } : {}),
    sessionId: ctx.session.runId, runId: ctx.session.runId, fallbackScope: options,
    model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
  }) : undefined;
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    // Budget the real AI SDK representation, then project only tool result values back
    // into Workflow's durable wire format. Calls/task input and replay identities stay exact.
    const facing = contextRuntime ? toAiSdkMessages({ messages, step: "step" in task ? task.step : taskDescriptor }) : [];
    const projected = contextRuntime ? await compactContext({
      policy: options.contextPolicy ? { ...options.contextPolicy, summaries: false } : false,
      runtime: contextRuntime, sessionId: ctx.session.runId,
      messages: facing as unknown as import("ai").ModelMessage[], system, tools, signal: ctx.abortSignal,
      projectCompletedWorkflowRounds: true,
    }) : [];
    const projectedMessages = contextRuntime ? messages.map((raw, index) => {
      if (propertyValue(raw, "role") !== "tool") return raw;
      const parts = propertyValue(projected[index], "content");
      if (!Array.isArray(parts)) throw new Error("Invalid Workflow context projection.");
      const entries = propertyValue(raw, "content");
      return { ...raw as object, content: (Array.isArray(entries) ? entries : [entries]).map((entry, part) => ({
        ...entry, result: propertyValue(propertyValue(parts[part], "output"), "value"),
      })) };
    }) : messages;
    const request = {
      model: ctx.model.modelId,
      system,
      messages: contextRuntime ? [...projected] : [...projectedMessages],
      tools,
      scope,
      task: taskDescriptor,
    };
    const priorEvents = await ctx.durability.priorEvents?.({ runId: ctx.session.runId }) ?? [];
    const replay = findStrictModelReplay<AiLoopResult>(priorEvents as readonly DurableHarnessEvent[], request);
    let result: AiLoopResult;
    let callId: string;
    let occurrenceId: string;
    const replayTurn = replay.kind === "inflight" ? replay.turn : turn;

    if (replay.kind === "completed") {
      result = replay.response;
      callId = replay.callId;
      occurrenceId = replay.occurrenceId ?? createEventId();
    } else {
      if (options.aiLoop === undefined) {
        return { kind: "delegate_to_default" };
      }
      callId = replay.kind === "inflight" ? replay.callId : createEventId();
      occurrenceId = replay.kind === "inflight" && replay.occurrenceId !== undefined
        ? replay.occurrenceId
        : createEventId();
      if (replay.kind === "none") {
        await emitHarnessOccurrence({
          type: "harness.model.called",
          runId: ctx.session.runId,
          appendIdempotencyKey: workflowAppendKey(
            ctx.session.runId,
            "harness.model.called",
            occurrenceId,
          ),
          occurrenceId,
          payload: {
            callId,
            turn,
            promptHash: hashHarnessPrompt(request),
            request,
          },
          metadata: {
            stepNumber: turn,
            model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
            request: {
              promptHash: sha256Hex(JSON.stringify({ system, messages: request.messages })),
              system: traceContentRef(system),
              messages: request.messages.map((message) => traceMessageForMetadata(message)),
              tools,
            },
          },
          ...occurrenceSinks(ctx),
        });
      }

      try {
        result = await options.aiLoop.generate({
          model: ctx.model.model,
          system,
          messages: [...projectedMessages],
          tools: executableTools,
          signal: ctx.abortSignal,
          step: "step" in task ? task.step : taskDescriptor,
          input: "input" in task ? task.input : undefined,
        });
      } catch (error) {
        await emitHarnessOccurrence({
          type: "harness.model.failed",
          runId: ctx.session.runId,
          appendIdempotencyKey: workflowAppendKey(
            ctx.session.runId,
            "harness.model.failed",
            occurrenceId,
          ),
          occurrenceId,
          payload: {
            callId,
            turn,
            durationMs: 0,
            error: errorEnvelope(error),
          },
          metadata: {
            stepNumber: turn,
            model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
            durationMs: 0,
            error: errorEnvelope(error),
          },
          ...occurrenceSinks(ctx),
        });
        throw error;
      }

      if (contextRuntime) await recordContextInputUsage(contextRuntime, contextInputRequest(contextRuntime, ctx.session.runId, { messages: projected, system, tools }), result, ctx.abortSignal);
      const output = result.output ?? result.text ?? "";
      const usage = normalizeHarnessUsage(result.usage);
      const responseText = modelResponseText(result, output);
      await emitHarnessOccurrence({
        type: "harness.model.responded",
        runId: ctx.session.runId,
        appendIdempotencyKey: workflowAppendKey(
          ctx.session.runId,
          "harness.model.responded",
          occurrenceId,
        ),
        occurrenceId,
        payload: {
          callId,
          turn,
          // See the single-turn site above: pricing reads model identity off the payload.
          model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
          response: {
            text: responseText,
            output,
            usage,
            ...(result.toolCalls === undefined ? {} : { toolCalls: result.toolCalls }),
          },
        },
        metadata: {
          stepNumber: turn,
          model: { provider: ctx.model.providerId, modelId: ctx.model.modelId },
          text: traceContentRef(responseText),
          usage,
          ...(result.toolCalls === undefined ? {} : { toolCalls: result.toolCalls }),
        },
        ...occurrenceSinks(ctx),
      });
    }

    // A turn that ends in tool calls is not terminal: AI SDK still reports `text: ""` (and a
    // text fallback `output`) for it, so only a turn with no tool calls ends the loop.
    const toolCalls = result.toolCalls ?? [];
    if (toolCalls.length === 0) {
      return modelLikeResultFromAiResult(task, result);
    }

    const toolResults = [];
    for (const [index, toolCall] of toolCalls.entries()) {
      const resultFor = (outcome: { readonly result: unknown; readonly isError?: true }) => ({
        toolName: toolCall.toolName,
        ...(toolCall.toolCallId === undefined ? {} : { toolCallId: toolCall.toolCallId }),
        ...outcome,
      });
      // A call the model got wrong (a tool it made up, arguments that fail the tool's schema, a
      // tool that throws) goes back to it as an error result so it can correct itself next turn.
      const tool = executableTools[toolCall.toolName];
      if (!isObject(tool) || typeof tool.execute !== "function") {
        toolResults.push(resultFor({
          result: `There is no tool named '${toolCall.toolName}'. Available tools: ${
            Object.keys(executableTools).join(", ") || "(none)"
          }.`,
          isError: true,
        }));
        continue;
      }
      try {
        toolResults.push(resultFor({
          result: await executeScopedToolCall(
            toolCall.toolName,
            toolCall.args,
            scope,
            index + 1,
            ctx,
            {
              caller: "model",
              turn: replayTurn,
              toolSet: executableTools,
            },
          ),
        }));
      } catch (error) {
        if (!isObject(error) || !recordedToolFailures.has(error) || ctx.abortSignal?.aborted === true) {
          throw error;
        }
        const failure = errorEnvelope(error);
        toolResults.push(resultFor({ result: `${String(failure.name)}: ${String(failure.message)}`, isError: true }));
      }
    }
    messages.push({
      role: "assistant",
      content: result.text ?? "",
      toolCalls,
    });
    messages.push({
      role: "tool",
      content: toolResults,
    });
  }

  throw new Error(`Workflow ${task.kind} task exceeded ${maxTurns} model turns.`);
}

function modelLikeResultFromAiResult(
  task: Exclude<WorkflowHarnessTask, { kind: "execute_step" }>,
  result: AiLoopResult,
): WorkflowHarnessResult {
  if (task.kind === "fix_step") {
    const output = result.output;
    const fixedSource = isObject(output) && typeof output.fixedSource === "string"
      ? output.fixedSource
      : "";
    const fixedOutput = isObject(output) && Object.hasOwn(output, "output") ? output.output : output;
    return {
      kind: "fix_step",
      output: fixedOutput,
      fixedSource,
      attempts: task.priorFixAttempts + 1,
    };
  }
  const raw = result.output ?? result.text;
  const output = typeof raw === "string" ? jsonFromPlannerText(raw) : raw;
  // `{ lwir }` is a bare wrapper; a reuse decision (`{ kind: "adapt", lwir, ... }`) keeps its shape.
  const lwir = isObject(output) && Object.hasOwn(output, "lwir") && typeof output.kind !== "string"
    ? output.lwir
    : output;
  return { kind: "plan", lwir };
}

/**
 * Read the JSON document out of a planner's text reply: bare JSON, JSON in a markdown fence, or
 * JSON with prose around it. Text that holds no JSON object is returned as is, so the validator
 * reports it and the repair prompt shows the model what it sent.
 */
function jsonFromPlannerText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```$/iu.exec(trimmed);
  const body = fenced?.[1] ?? trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  for (const candidate of [body, start >= 0 && end > start ? body.slice(start, end + 1) : undefined]) {
    if (candidate === undefined) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  return text;
}

function normalizeHarnessUsage(usage: AiLoopResult["usage"] | undefined): NormalizedUsage {
  return stripUndefined({
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cachedInputTokens: usage?.cachedInputTokens,
    reasoningTokens: usage?.reasoningTokens,
  }) as NormalizedUsage;
}

function modelResponseText(result: AiLoopResult, output: unknown): string {
  const text = result.text ?? String(output);
  if (text.length > 0) {
    return text;
  }
  return (result.toolCalls?.length ?? 0) > 0 ? "[tool_calls]" : "[empty]";
}

/**
 * The task as the model's first user message. A plan task's systemMessage already goes into the
 * system prompt (see {@link modelLikeSystem}), so it is left out here rather than sent twice.
 */
function modelLikeUserContent(
  task: Exclude<WorkflowHarnessTask, { kind: "execute_step" }>,
): unknown {
  if (task.kind !== "plan" || typeof task.systemMessage !== "string") {
    return task;
  }
  const { systemMessage: _inSystemPrompt, ...rest } = task;
  return rest;
}

function modelLikeSystem(
  task: Exclude<WorkflowHarnessTask, { kind: "execute_step" }>,
  ctx: WorkflowHarnessContext,
): string {
  const base = systemWithSkills(ctx.system, ctx.skills);
  if (task.kind === "plan" && typeof task.systemMessage === "string") {
    return base.length === 0
      ? task.systemMessage
      : `${base}\n\n${task.systemMessage}`;
  }
  return base;
}

function systemWithSkills(system: string | undefined, skills: readonly WorkflowSkillDescriptor[]): string {
  const skillSection = skillPromptSection(skills);
  if (skillSection === undefined) {
    return system ?? "";
  }
  if (system === undefined || system.length === 0) {
    return skillSection;
  }
  if (system.includes("<available_skills>")) {
    return system;
  }
  return `${system}\n\n${skillSection}`;
}

function joinSystemPrompts(base: string, stepSystem: string | undefined): string {
  if (stepSystem === undefined || stepSystem.length === 0) {
    return base;
  }
  return base.length === 0 ? stepSystem : `${base}\n\n${stepSystem}`;
}

function skillPromptSection(skills: readonly WorkflowSkillDescriptor[]): string | undefined {
  if (skills.length === 0) {
    return undefined;
  }
  const lines = [
    "Skills are specialized instructions for specific tasks. When a task matches a skill's description, read that skill before acting and follow it. A skill lives in its own directory under .agents/skills/ - resolve any relative paths it mentions (e.g. references/, scripts/) against that directory.",
    "",
    "<available_skills>",
  ];
  for (const entry of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(entry.name)}</name>`);
    lines.push(`    <description>${escapeXml(entry.description)}</description>`);
    lines.push(`    <read>cat .agents/skills/${escapeXml(entry.name)}/SKILL.md</read>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

async function emitExecuteStep(
  ctx: WorkflowHarnessContext,
  type: "harness.execute_step.started" | "harness.execute_step.succeeded",
  step: WorkflowStep,
  stepContext: WorkflowStepContext,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const safeExtra = eventSafeRecord(extra);
  await emitHarnessOccurrence({
    type,
    runId: ctx.session.runId,
    appendIdempotencyKey: workflowAppendKey(
      ctx.session.runId,
      type,
      `${stepContext.stepPath}:${stepContext.visitIndex}:attempt:${stepContext.attempt ?? 1}` +
        (stepContext.repairAttempt === undefined ? "" : `:repair:${stepContext.repairAttempt}`),
    ),
    payload: {
      runId: ctx.session.runId,
      stepId: step.id,
      uses: step.uses,
      stepPath: stepContext.stepPath,
      visitIndex: stepContext.visitIndex,
      ...safeExtra,
    },
    metadata: {
      runId: ctx.session.runId,
      stepId: step.id,
      uses: step.uses,
      stepPath: stepContext.stepPath,
      visitIndex: stepContext.visitIndex,
      ...safeExtra,
    },
    ...occurrenceSinks(ctx),
  });
}

function workflowAppendKey(runId: string, eventType: string, logicalEventId: string): string {
  return createHarnessAppendIdempotencyKey({ runId, eventType, logicalEventId });
}

function eventSafeRecord(value: Record<string, unknown>): JsonObject {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = eventSafeValue(item);
    if (key === "output" && item === undefined) {
      out.outputUndefined = true;
    }
  }
  return out as JsonObject;
}

function eventSafeValue(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => eventSafeValue(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = eventSafeValue(item);
  }
  return out;
}

function occurrenceSinks(
  ctx: WorkflowHarnessContext,
): { durability: WorkflowHarnessDurabilitySink; trace?: WorkflowHarnessTraceSink } {
  return {
    durability: ctx.durability,
    ...(ctx.trace === undefined ? {} : { trace: ctx.trace }),
  };
}

function workflowToolRefs(tools: Readonly<Record<string, unknown>>): JsonObject[] {
  return toolRefsForDurableRequest(tools as Parameters<typeof toolRefsForDurableRequest>[0]);
}

function workflowToolsForContext(ctx: WorkflowHarnessContext): Record<string, unknown> {
  const tools = { ...ctx.tools };
  const bash = (ctx as WorkflowHarnessContext & { readonly bash?: unknown }).bash;
  if (!Object.hasOwn(tools, "bash") && bash !== undefined) {
    tools.bash = bash;
  }
  return tools;
}

function traceMessageForMetadata(message: unknown): JsonObject {
  if (isRecord(message)) {
    return {
      ...(typeof message.role === "string" ? { role: message.role } : {}),
      content: traceContentRef(Object.hasOwn(message, "content") ? message.content : message),
    };
  }
  return { content: traceContentRef(message) };
}

type StrictModelReplay<TResponse> =
  | { readonly kind: "none" }
  | {
      readonly kind: "inflight";
      readonly turn: number;
      readonly callId: string;
      readonly occurrenceId?: string;
    }
  | {
      readonly kind: "completed";
      readonly turn: number;
      readonly callId: string;
      readonly response: TResponse;
      readonly occurrenceId?: string;
    };

function findStrictModelReplay<TResponse>(
  events: readonly DurableHarnessEvent[],
  request: {
    readonly model: string;
    readonly messages: readonly unknown[];
    readonly tools: readonly unknown[];
    readonly system?: string;
    readonly scope?: Record<string, unknown>;
    readonly step?: unknown;
    readonly task?: unknown;
  },
): StrictModelReplay<TResponse> {
  const replay = findModelReplay<TResponse>(events, request);
  if (replay.kind === "none") {
    return replay;
  }
  const started = findStrictModelStartedEvent(events, request, replay.callId, replay.turn);
  if (started === undefined) {
    return { kind: "none" };
  }
  return {
    ...replay,
    ...(started.occurrenceId === undefined ? {} : { occurrenceId: started.occurrenceId }),
  };
}

function findStrictModelStartedEvent(
  events: readonly DurableHarnessEvent[],
  request: unknown,
  callId: string,
  turn: number,
): DurableHarnessEvent | undefined {
  const promptHash = hashHarnessPrompt(request);
  return [...events]
    .filter((event) =>
      event.type === "harness.model.called" &&
      event.payload.promptHash === promptHash &&
      event.payload.callId === callId &&
      event.payload.turn === turn
    )
    .sort((left, right) => right.sequence - left.sequence)[0];
}

function findInflightToolOccurrenceId(
  events: readonly DurableHarnessEvent[],
  candidate: {
    readonly caller: "model" | "code";
    readonly toolName: string;
    readonly args: unknown;
    readonly callIndex: number;
    readonly turn?: number;
    readonly scope: Record<string, unknown>;
  },
  callId: string,
): string | undefined {
  const replayHash = hashHarnessToolCall(candidate);
  const event = [...events]
    .filter((item) =>
      item.type === "harness.tool_call.started" &&
      item.payload.callId === callId &&
      hashToolCallEvent(item) === replayHash
    )
    .sort((left, right) => right.sequence - left.sequence)[0];
  return event?.occurrenceId;
}

function hashToolCallEvent(event: DurableHarnessEvent): string | undefined {
  const caller = event.payload.caller;
  const toolName = event.payload.toolName;
  if ((caller !== "code" && caller !== "model") || typeof toolName !== "string" || !Object.hasOwn(event.payload, "args")) {
    return undefined;
  }
  const scope = isRecord(event.payload.scope) ? event.payload.scope : undefined;
  const turn = typeof event.payload.turn === "number" ? event.payload.turn : undefined;
  return hashHarnessToolCall({
    caller,
    toolName,
    args: event.payload.args,
    ...(typeof event.payload.callIndex === "number" ? { callIndex: event.payload.callIndex } : {}),
    ...(caller === "model" ? { turn: turn ?? 1 } : {}),
    ...(scope === undefined ? {} : { scope }),
  });
}

/**
 * Match a tool name against a permission glob where `*` stands for any run of
 * characters. Mirrors `matchToolGlob` in little-workflow's `permission.ts` —
 * the documented `PermissionRule.tool` contract (e.g. `"*"`, `"bash*"`) —
 * duplicated here because little-harness cannot depend on little-workflow.
 */
function matchToolPermissionGlob(pattern: string, toolName: string): boolean {
  if (pattern === "*") return true;
  const regex = pattern
    .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*");
  return new RegExp(`^${regex}$`, "u").test(toolName);
}

async function assertToolAllowed(
  toolName: string,
  args: unknown,
  ctx: WorkflowHarnessContext,
): Promise<void> {
  const rules = ctx.permissions?.ruleset ?? [];
  const matchingRules = rules.filter((rule) => matchToolPermissionGlob(rule.tool, toolName));
  if (matchingRules.some((rule) => rule.action === "deny")) {
    throw new Error(`Tool '${toolName}' denied by workflow permissions.`);
  }
  if (!matchingRules.some((rule) => rule.action === "ask")) {
    return;
  }
  if (ctx.permissions?.onAsk === undefined) {
    throw new Error(`Tool '${toolName}' requires approval but no approval callback is configured.`);
  }
  const approved = await ctx.permissions.onAsk({ tool: toolName, args });
  if (!approved) {
    throw new Error(`Tool '${toolName}' approval declined.`);
  }
}

function aiLoopFromAiSdkModule(aiSdkModule: AiSdkModuleLike | undefined): AiLoopAdapter | undefined {
  if (aiSdkModule === undefined) {
    return undefined;
  }
  if (typeof aiSdkModule.generateText !== "function") {
    throw new TypeError("workflowHarness aiSdkModule requires generateText.");
  }

  return {
    async generate(options): Promise<AiLoopResult> {
      const output = outputSpecForAiSdkStep(options.step);
      // The AI SDK asks OpenAI for strict outputs, and OpenAI refuses a schema that its strict mode can't hold.
      // Such a schema goes without strict: the workflow checks the output against it anyway.
      const schema = closedSchema(output.schema);
      const strict = isOpenaiStrictSchema(schema);
      const effort = isRecord(options.step) && options.step.uses === "ai.generate" && isRecord(options.step.with)
        ? options.step.with.effort as HarnessReasoning | undefined
        : undefined;
      const request = stripUndefined({
        model: options.model,
        ...(effort === undefined ? {} : {
          prepareStep: turnReasoning(effort, undefined).prepareStep(async () => undefined),
        }),
        // An ai.generate step with no with.system and no harness system has "" here; Anthropic
        // rejects an empty system block, so leave it out.
        instructions: options.system?.trim() ? options.system : undefined,
        messages: toAiSdkMessages(options),
        tools: modelFacingTools(options.tools, aiSdkModule.jsonSchema),
        abortSignal: options.signal,
        output: aiSdkOutputSpec(aiSdkModule, strict ? { ...output, schema } : output),
        providerOptions: output.schema === undefined || strict ? undefined : { openai: { strictJsonSchema: false } },
      });
      const rawResult = await callAiSdkGenerate(aiSdkModule, request);
      const result = isRecord(rawResult) ? rawResult : {};
      const text = safeRead(result, "text");
      const reasoning = safeRead(result, "reasoningText");
      const generated = outputFromAiSdkResult(result);
      const toolCalls = toolCallsFromAiSdkRaw(result);
      const usage = normalizeAiSdkUsage(result);
      return {
        ...(generated === undefined ? {} : { output: generated }),
        ...(typeof text === "string" ? { text } : {}),
        ...(typeof reasoning === "string" && reasoning.length > 0 ? { reasoning } : {}),
        ...(toolCalls === undefined ? {} : { toolCalls }),
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}

async function callAiSdkGenerate(aiSdkModule: AiSdkModuleLike, request: JsonObject): Promise<unknown> {
  if (typeof aiSdkModule.streamText === "function") {
    // streamText reports a failed model call (auth, rate limit, overload) only to `onError`
    // (default: console.error) and as an `error` stream part, then rejects its result promises
    // with a generic NoOutputGeneratedError. Capture the call's own error so it is thrown.
    const streamErrors: unknown[] = [];
    const stream = aiSdkModule.streamText({
      ...request,
      onError: ({ error }: { readonly error: unknown }) => {
        streamErrors.push(error);
      },
    });
    return resolveAiSdkStreamResult(stream, streamErrors);
  }
  return aiSdkModule.generateText!(request);
}

async function resolveAiSdkStreamResult(stream: unknown, streamErrors: readonly unknown[]): Promise<JsonObject> {
  if (!isRecord(stream)) {
    throw new TypeError("workflowHarness aiSdkModule.streamText did not return an object.");
  }
  // `text` and `finishReason` reject only when the call itself failed, so they propagate.
  // The rest stay tolerant: `output` also rejects for a turn that ended in tool calls.
  let text: unknown;
  let finishReason: unknown;
  try {
    text = await stream.text;
    finishReason = await stream.finishReason;
  } catch (error) {
    throw streamErrors[0] ?? error;
  }
  if (streamErrors.length > 0) {
    throw streamErrors[0];
  }
  return stripUndefined({
    text,
    reasoningText: await settleValue(stream.reasoningText),
    toolCalls: await settleValue(stream.toolCalls),
    output: await settleValue(stream.output),
    object: await settleValue(stream.object),
    // AI SDK 7: `usage` totals every step (the deprecated `totalUsage` is its alias).
    usage: await settleValue(stream.usage),
    finishReason,
    providerMetadata: await settleValue(stream.providerMetadata),
  });
}

function settleValue(value: unknown): Promise<unknown> {
  return Promise.resolve(value).then((resolved) => resolved, () => undefined);
}

function outputSpecForAiSdkStep(step: unknown): JsonObject {
  if (isRecord(step)) {
    const output = step.output;
    if (isRecord(output) && typeof output.mode === "string") {
      return output;
    }
    if (step.kind === "plan") {
      // Plain text, parsed after the call (see jsonFromPlannerText). An open object schema
      // doesn't survive native structured output: @ai-sdk/anthropic sets additionalProperties
      // to false on every object, so Claude could only ever answer `{}`. The planning prompt
      // already asks for the JSON document alone.
      return { mode: "text" };
    }
  }
  return { mode: "text" };
}

function aiSdkOutputSpec(aiSdkModule: AiSdkModuleLike, output: JsonObject): unknown {
  const mode = typeof output.mode === "string" ? output.mode : "text";
  if (mode === "text") {
    return requiredAiSdkOutputHelper(aiSdkModule, "text")();
  }
  if (mode === "choice") {
    return requiredAiSdkOutputHelper(aiSdkModule, "choice")(stripUndefined({
      options: Array.isArray(output.values) ? output.values : undefined,
      name: output.name,
      description: output.description,
    }));
  }
  if (mode === "json") {
    return requiredAiSdkOutputHelper(aiSdkModule, "json")(stripUndefined({
      name: output.name,
      description: output.description,
    }));
  }
  return requiredAiSdkOutputHelper(aiSdkModule, "object")(stripUndefined({
    schema: wrapAiSdkJsonSchema(aiSdkModule, inRequiredOrder(output.schema)),
    name: output.name,
    description: output.description,
  }));
}

/**
 * A model writes an object's fields in the order of `properties`, so what leads to a decision has to come before it.
 * A stored plan is canonical JSON, which sorts `properties` by name, but `required` is a list and keeps the author's
 * order. The fields follow it, and optional ones come last.
 */
function inRequiredOrder(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const ordered: Record<string, unknown> = { ...schema };
  if (isRecord(schema.properties)) {
    const properties = schema.properties, required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
    const first = required.filter((name): name is string => typeof name === "string" && Object.hasOwn(properties, name));
    ordered.properties = Object.fromEntries([...new Set([...first, ...Object.keys(properties)])].map((name) => [name, inRequiredOrder(properties[name])]));
  }
  for (const key of ["$defs", "definitions"]) {
    const named = schema[key];
    if (isRecord(named)) ordered[key] = Object.fromEntries(Object.entries(named).map(([name, each]) => [name, inRequiredOrder(each)]));
  }
  if (schema.items !== undefined) ordered.items = Array.isArray(schema.items) ? schema.items.map(inRequiredOrder) : inRequiredOrder(schema.items);
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    const list = schema[key];
    if (Array.isArray(list)) ordered[key] = list.map(inRequiredOrder);
  }
  return ordered;
}

const OPENAI_STRICT_KEYS = new Set([
  "additionalProperties", "anyOf", "const", "description", "enum", "items", "properties", "required", "title", "type",
]);

/**
 * An object that lists its properties and says nothing about others gets no others from a model. What a closed
 * schema allows, the open one allows too.
 */
function closedSchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const closed: Record<string, unknown> = { ...schema };
  if (isRecord(schema.properties)) {
    closed.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, each]) => [name, closedSchema(each)]));
    closed.additionalProperties ??= false;
  }
  if (schema.items !== undefined) closed.items = closedSchema(schema.items);
  if (Array.isArray(schema.anyOf)) closed.anyOf = schema.anyOf.map(closedSchema);
  return closed;
}

/** OpenAI's strict mode wants every object closed and every property required, and knows few keywords. */
function isOpenaiStrictSchema(schema: unknown): boolean {
  if (!isRecord(schema) || Object.keys(schema).some((key) => !OPENAI_STRICT_KEYS.has(key))) return false;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  if (schema.type === "object" || schema.properties !== undefined) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (schema.additionalProperties !== false || Object.keys(properties).some((name) => !required.includes(name))) return false;
  }
  return [
    ...Object.values(properties),
    ...(schema.items === undefined ? [] : [schema.items]),
    ...(Array.isArray(schema.anyOf) ? schema.anyOf : []),
  ].every(isOpenaiStrictSchema);
}

function requiredAiSdkOutputHelper(
  aiSdkModule: AiSdkModuleLike,
  name: "text" | "object" | "array" | "choice" | "json",
): AiSdkOutputHelper {
  const helper = aiSdkModule.Output?.[name];
  if (typeof helper !== "function") {
    throw new TypeError(`workflowHarness aiSdkModule requires Output.${name}.`);
  }
  return helper;
}

function wrapAiSdkJsonSchema(aiSdkModule: AiSdkModuleLike, schema: unknown): unknown {
  if (typeof aiSdkModule.jsonSchema !== "function" || !isPlainJsonSchemaObject(schema)) {
    return schema;
  }
  return aiSdkModule.jsonSchema(schema);
}

function modelFacingTools(
  tools: Record<string, unknown>,
  jsonSchemaHelper: ((schema: unknown) => unknown) | undefined,
): Record<string, unknown> {
  const facing: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (!isRecord(tool)) {
      facing[name] = tool;
      continue;
    }
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(tool)) {
      if (key === "execute") {
        continue;
      }
      if ((key === "inputSchema" || key === "outputSchema") && isPlainJsonSchemaObject(value)) {
        next[key] = jsonSchemaHelper === undefined ? value : jsonSchemaHelper(value);
        continue;
      }
      next[key] = value;
    }
    facing[name] = next;
  }
  return facing;
}

function toAiSdkMessages(options: Pick<Parameters<AiLoopAdapter["generate"]>[0], "messages" | "step">): readonly JsonObject[] {
  const configuredPrompt = stringProperty(propertyValue(options.step, "with"), "prompt");
  const messages: JsonObject[] = [];
  let userSeen = false;

  for (const raw of options.messages) {
    const role = stringProperty(raw, "role");
    const content = propertyValue(raw, "content");

    if (role === "assistant") {
      const toolCalls = arrayProperty(raw, "toolCalls") ?? arrayProperty(content, "toolCalls");
      if (toolCalls !== undefined) {
        messages.push({
          role: "assistant",
          content: toolCalls.map((toolCall, index) => ({
            type: "tool-call",
            toolCallId: stringProperty(toolCall, "toolCallId") ?? `call_${index + 1}`,
            toolName: stringProperty(toolCall, "toolName") ?? "tool",
            input: propertyValue(toolCall, "args") ?? {},
          })),
        });
      } else {
        messages.push({ role: "assistant", content: jsonForPrompt(content) });
      }
      continue;
    }

    if (role === "tool") {
      const entries = Array.isArray(content) ? content : [content];
      messages.push({
        role: "tool",
        content: entries.map((entry, index) => ({
          type: "tool-result",
          toolCallId: stringProperty(entry, "toolCallId") ?? `call_${index + 1}`,
          toolName: stringProperty(entry, "toolName") ?? "tool",
          output: propertyValue(entry, "isError") === true
            ? { type: "error-text", value: String(propertyValue(entry, "result")) }
            : { type: "json", value: propertyValue(entry, "result") ?? null },
        })),
      });
      continue;
    }

    const base = jsonForPrompt(content);
    const text = !userSeen && configuredPrompt !== undefined
      ? `${configuredPrompt}\n\nInput:\n${base}`
      : base;
    userSeen = true;
    messages.push({ role: "user", content: text });
  }

  return messages;
}

function outputFromAiSdkResult(result: Record<string, unknown>): unknown {
  if (Object.hasOwn(result, "output")) {
    return safeRead(result, "output");
  }
  if (Object.hasOwn(result, "object")) {
    return safeRead(result, "object");
  }
  if (Object.hasOwn(result, "text")) {
    return safeRead(result, "text");
  }
  return undefined;
}

function toolCallsFromAiSdkRaw(raw: Record<string, unknown>): AiLoopResult["toolCalls"] | undefined {
  const candidate = safeRead(raw, "toolCalls");
  if (!Array.isArray(candidate)) {
    return undefined;
  }
  const toolCalls: Array<NonNullable<AiLoopResult["toolCalls"]>[number]> = [];
  for (const [index, rawToolCall] of candidate.entries()) {
    const toolName = stringProperty(rawToolCall, "toolName");
    if (toolName === undefined) {
      continue;
    }
    toolCalls.push({
      toolName,
      args: propertyValue(rawToolCall, "args") ?? propertyValue(rawToolCall, "input"),
      toolCallId: stringProperty(rawToolCall, "toolCallId") ?? `call_${index + 1}`,
    });
  }
  return toolCalls.length === 0 ? undefined : toolCalls;
}

function normalizeAiSdkUsage(result: Record<string, unknown>): AiLoopResult["usage"] | undefined {
  // AI SDK 7: `usage` totals every step; `totalUsage` only appears on v6-shaped results.
  const usage = isRecord(result.usage) ? result.usage : result.totalUsage;
  if (!isRecord(usage)) {
    return undefined;
  }
  return stripUndefined({
    inputTokens: numberValue(usage.inputTokens, usage.promptTokens),
    outputTokens: numberValue(usage.outputTokens, usage.completionTokens),
    cachedInputTokens: numberValue(
      nestedNumber(usage, "inputTokenDetails", "cacheReadTokens"),
      usage.cachedInputTokens,
      nestedNumber(usage, "inputTokenDetails", "cachedTokens"),
      nestedNumber(usage, "promptTokensDetails", "cachedTokens"),
    ),
    reasoningTokens: numberValue(
      nestedNumber(usage, "outputTokenDetails", "reasoningTokens"),
      usage.reasoningTokens,
      nestedNumber(usage, "completionTokensDetails", "reasoningTokens"),
    ),
  }) as AiLoopResult["usage"];
}

function nestedNumber(record: Record<string, unknown>, outer: string, inner: string): unknown {
  const nested = record[outer];
  return isRecord(nested) ? nested[inner] : undefined;
}

function numberValue(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function safeRead(result: Record<string, unknown>, key: string): unknown {
  try {
    return result[key];
  } catch {
    return undefined;
  }
}

function propertyValue(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function stringProperty(value: unknown, key: string): string | undefined {
  const candidate = propertyValue(value, key);
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function arrayProperty(value: unknown, key: string): readonly unknown[] | undefined {
  const candidate = propertyValue(value, key);
  return Array.isArray(candidate) ? candidate : undefined;
}

function jsonForPrompt(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function isPlainJsonSchemaObject(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  if ((schema as Record<symbol, unknown>)[Symbol.for("vercel.ai.schema")] === true) {
    return false;
  }
  if (typeof (schema as { parse?: unknown }).parse === "function") {
    return false;
  }
  if (typeof (schema as { safeParse?: unknown }).safeParse === "function") {
    return false;
  }
  const jsonSchemaKeys = [
    "$ref",
    "$defs",
    "type",
    "properties",
    "items",
    "required",
    "additionalProperties",
    "enum",
    "const",
    "anyOf",
    "oneOf",
    "allOf",
  ];
  return jsonSchemaKeys.some((key) => Object.hasOwn(schema, key));
}

function toolCallScopeForStepContext(stepContext: WorkflowStepContext): Record<string, unknown> {
  return stripUndefined({
    ...(isRecord(stepContext.toolCallScope) ? stepContext.toolCallScope : {}),
    stepPath: stepContext.stepPath,
    visitIndex: stepContext.visitIndex,
    attempt: stepContext.attempt,
  });
}

function runtimeToolExecutionContext(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function runtimeToolContextString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const property = value[key];
  return typeof property === "string" ? property : undefined;
}

function runtimeToolContextNumber(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const property = value[key];
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function runtimeToolContextSignal(value: unknown): AbortSignal | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return value.signal instanceof AbortSignal ? value.signal : undefined;
}

function stripUndefined(value: Record<string, unknown>): JsonObject {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = item;
    }
  }
  return result as JsonObject;
}

function traceContentRef(value: unknown): JsonObject {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const preview = text === undefined ? "" : text.slice(0, 200);
  return {
    captured: true,
    preview,
    truncated: text !== undefined && text.length > preview.length,
    bytes: new TextEncoder().encode(text ?? "").byteLength,
    sha256: sha256Hex(text ?? ""),
  };
}

function errorEnvelope(error: unknown): JsonObject {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
    };
  }
  return { name: "NonError", message: String(error) };
}

function errorFromReplayEnvelope(value: unknown): Error {
  const envelope = isObject(value) ? value : {};
  const error = new Error(typeof envelope.message === "string" ? envelope.message : "Workflow tool call failed.");
  error.name = typeof envelope.name === "string" ? envelope.name : "Error";
  return Object.assign(error, envelope);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNever(value: never): never {
  throw new Error(`Unsupported workflow harness task: ${JSON.stringify(value)}`);
}
