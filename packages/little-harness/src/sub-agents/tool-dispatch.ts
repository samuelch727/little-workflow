import type { ToolSet } from "ai";
import { hashHarnessToolCall, sha256Digest, type DurableHarnessEvent } from "../events/durability.js";
import { toolCallMetadata, toolCallPayload, type ToolCallMetadataInput } from "../execution/tool-events.js";
import { json, type Json } from "../harness-contract-v1/harness.js";
import type { CodeToolCallResult } from "../reviewer-code-contract.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type { FileWriter, HarnessEvent, JsonObject } from "../types.js";
import type { AgentJournal } from "./journal.js";
import type { ToolGateTrace } from "../tool-gate.js";
import { AgentBoundaryError } from "./meter.js";

type ToolEventType = "harness.tool_call.started" | "harness.tool_call.succeeded" | "harness.tool_call.failed";
export type AgentToolEvent = Omit<HarnessEvent<ToolEventType>, "sessionId" | "timestamp"> & {
  payload: JsonObject;
};
type ToolRequest = { name: string; args: Json; sourceCallId: string; modelAttempt: number };

export function createChildToolDispatch(options: {
  journal: AgentJournal;
  invocationKey: string;
  positionKey: string;
  runId: string;
  parentExecutionId: string;
  parentEventId: string;
  stepId: string | undefined;
  tools: readonly string[];
  files: FileWriter;
  trace: ResolvedHarnessTraceOptions;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  emit(event: AgentToolEvent): Promise<void>;
  getTools(): ToolSet;
  toolGateTrace?: ((id: string) => ToolGateTrace | undefined) | undefined;
}) {
  const active = new Map<string, { fingerprint: string; result: Promise<CodeToolCallResult> }>();

  return async (request: ToolRequest): Promise<CodeToolCallResult> => {
    const { name, args, sourceCallId, modelAttempt } = request;
    await options.assertCurrent();
    const tools = options.getTools();
    const execute = options.tools.includes(name) && Object.hasOwn(tools, name) ? tools[name]?.execute : undefined;
    if (!execute) throw new AgentBoundaryError("tool_denied", true);

    const scope = { subAgentRunId: options.runId, modelAttempt };
    const callId = `agent_tool_${sha256Digest([scope, sourceCallId]).slice(7)}`;
    const candidate = { caller: "model" as const, toolName: name, args, scope };
    const fingerprint = hashHarnessToolCall(candidate);
    const prior = active.get(callId);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) throw new AgentBoundaryError("tool_replay_diverged");
      const result = await prior.result;
      await options.assertCurrent();
      return result;
    }

    const toolCall = { toolCallId: callId, toolName: name, input: args };
    const facts = { caller: candidate.caller, scope, toolCall };
    const startEventId = `evt_${sha256Digest([callId, "started"]).slice(7)}`;
    const record = (type: ToolEventType, sequence: number, facts: ToolCallMetadataInput & { caller: string }) => ({
      type, runId: options.parentExecutionId, occurrenceId: callId, sequence, payload: toolCallPayload(facts),
    });
    async function emit(event: DurableHarnessEvent & { type: ToolEventType }, facts: ToolCallMetadataInput & { caller: string }) {
      const { type } = event;
      const started = type === "harness.tool_call.started";
      const metadata = await toolCallMetadata(facts, options.files, options.trace);
      await options.emit({
        type, occurrenceId: callId, payload: event.payload, metadata: { ...metadata, subAgentRunId: options.runId },
        eventId: started ? startEventId : `evt_${sha256Digest([callId, type]).slice(7)}`,
        parentEventId: started ? options.parentEventId : startEventId,
        ...(options.stepId === undefined ? {} : { stepId: options.stepId }),
      });
    }

    const result = (async () => {
      const start = record("harness.tool_call.started", 1, facts);
      const replay = await options.journal.claimTool(options.invocationKey, options.positionKey, start, candidate);
      await options.assertCurrent();
      if (replay.kind === "completed") return { status: "ok" as const, value: json(replay.result ?? null) };
      if (replay.kind === "diverged") throw new AgentBoundaryError("tool_replay_diverged");
      if (replay.kind === "inflight") throw new AgentBoundaryError("tool_effect_uncertain");
      if (replay.kind === "failed") throw new AgentBoundaryError("tool_unavailable");

      await emit(start, facts);
      await options.assertCurrent();
      const startedAt = performance.now();
      let output: Json | undefined;
      try {
        const value = await execute(args, { toolCallId: callId, messages: [], context: {}, abortSignal: options.signal });
        await options.assertCurrent();
        if (value !== undefined) output = json(value);
      } catch (error) {
        // The attempt may have acted already. Record only a safe failure envelope and retain
        // the claim even if terminal acknowledgement fails. A retry never calls it again.
        const failure = { ...facts, gate: options.toolGateTrace?.(callId), durationMs: performance.now() - startedAt,
          success: false, error: { name: "ToolCallError", message: "Child tool call failed." } };
        const terminal = record("harness.tool_call.failed", 2, failure);
        await emit(terminal, failure);
        await options.journal.finishTool(options.invocationKey, options.positionKey, terminal);
        throw error instanceof AgentBoundaryError ? error : new AgentBoundaryError("tool_unavailable");
      }
      const success = { ...facts, gate: options.toolGateTrace?.(callId), output, durationMs: performance.now() - startedAt, success: true };
      const terminal = record("harness.tool_call.succeeded", 2, success);
      await emit(terminal, success);
      await options.journal.finishTool(options.invocationKey, options.positionKey, terminal);
      await options.assertCurrent();
      return { status: "ok" as const, value: output ?? null };
    })();
    active.set(callId, { fingerprint, result });
    try { return await result; }
    finally { active.delete(callId); }
  };
}
