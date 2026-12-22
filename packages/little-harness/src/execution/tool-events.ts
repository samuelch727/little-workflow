import type { McpToolMetadata } from "../mcp-tool-metadata.js";
import { captureTraceContent } from "../trace/content.js";
import { createTraceErrorEnvelope } from "../trace/error.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type { FileWriter, HarnessEventInput, JsonObject } from "../types.js";
import type { ToolGateTrace } from "../tool-gate.js";
import { SnapshotSkillLookupError } from "../errors.js";

export type ToolCallMetadataInput = {
    stepNumber?: number | undefined;
    toolCall: { toolName: string; toolCallId: string; input?: unknown };
    caller?: "model" | "code" | "runtime" | string | undefined;
    callIndex?: number | undefined;
    mcp?: McpToolMetadata | undefined;
    gate?: ToolGateTrace | undefined;
    scope?: JsonObject | undefined;
    success?: boolean | undefined;
    durationMs?: number | undefined;
    error?: unknown;
    output?: unknown;
    result?: unknown;
};

export async function toolCallEventData(
  event: ToolCallMetadataInput & { caller: "model" | "code" | "runtime" | string },
  files: FileWriter,
  traceOptions: ResolvedHarnessTraceOptions,
): Promise<{ readonly payload: JsonObject; readonly metadata: JsonObject }> {
  const metadata = await toolCallMetadata(event, files, traceOptions);
  return { payload: toolCallPayload(event), metadata };
}

export function toolCallPayload(
  event: ToolCallMetadataInput & { caller: string },
): JsonObject {
  const output = toolOutput(event);
  const payload: JsonObject = {
    callId: event.toolCall.toolCallId,
    caller: event.caller,
    toolName: event.toolCall.toolName,
    args: "input" in event.toolCall ? event.toolCall.input : undefined,
    ...(event.gate === undefined ? {} : { effect: event.gate.effect }),
    ...(event.gate?.stubbed === true ? { stubbed: true } : {}),
  };
  if (event.stepNumber !== undefined) {
    payload.turn = event.stepNumber + 1;
  }
  if (event.callIndex !== undefined) {
    payload.callIndex = event.callIndex;
  }
  if (event.scope !== undefined) {
    payload.scope = event.scope;
  }
  if (event.durationMs !== undefined) {
    payload.durationMs = event.durationMs;
  }
  if (output !== undefined) {
    payload.result = output;
  } else if (event.success === true) {
    // A void tool still succeeded. Without this marker replay reads the call as inflight
    // and runs its side effect again.
    payload.resultUndefined = true;
  }
  if (event.success === false) {
    payload.error = createTraceErrorEnvelope(event.error);
  }
  return payload;
}

export async function toolCallMetadata(
  event: ToolCallMetadataInput,
  files: FileWriter,
  traceOptions: ResolvedHarnessTraceOptions,
): Promise<JsonObject> {
  const metadata: JsonObject = {
    toolName: event.toolCall.toolName,
    toolCallId: event.toolCall.toolCallId,
    caller: event.caller ?? "model",
    ...(event.mcp === undefined ? {} : { mcp: event.mcp }),
    ...event.gate,
  };
  if (event.stepNumber !== undefined) {
    metadata.stepId = `step_${event.stepNumber + 1}`;
  }

  if ("input" in event.toolCall && traceOptions.content.captureToolInputs) {
    metadata.input = await captureTraceContent({
      value: event.toolCall.input,
      label: `tool-input/${event.toolCall.toolName}`,
      files,
      traceOptions,
    });
  }

  const output = toolOutput(event);
  if (output !== undefined && traceOptions.content.captureToolOutputs) {
    metadata.output = await captureTraceContent({
      value: output,
      label: `tool-output/${event.toolCall.toolName}`,
      files,
      traceOptions,
    });
    const spooled = event.gate?.stubbed === true ? undefined : spooledOutputMetadata(output);
    if (spooled) {
      metadata.spooled = spooled;
    }
  }

  if (event.durationMs !== undefined) {
    metadata.durationMs = event.durationMs;
  }
  if (event.success === false) {
    // Keep the model's hint under the model-content capture policy. The durable
    // failure retains the original error so replay can reproduce the response.
    metadata.error = event.error instanceof Error && event.error.name === SnapshotSkillLookupError.errorName
      ? { name: "HarnessInputError", message: SnapshotSkillLookupError.genericMessage }
      : createTraceErrorEnvelope(event.error);
  }
  return metadata;
}

export type StepToolEmitter = (
  type: "harness.tool_call.started" | "harness.tool_call.succeeded" | "harness.tool_call.failed",
  event: ToolCallMetadataInput,
) => Promise<void>;

export function stepToolEmitter(
  emit: (event: HarnessEventInput) => Promise<void>,
  files: FileWriter,
  traceOptions: ResolvedHarnessTraceOptions,
): StepToolEmitter {
  return async (type, event) => emit({
    type,
    occurrenceId: event.toolCall.toolCallId,
    ...(await toolCallEventData({ ...event, caller: "workflow" }, files, traceOptions)),
  });
}

function toolOutput(event: ToolCallMetadataInput): unknown {
  const dynamicEvent = event as Record<string, unknown>;
  return "output" in dynamicEvent
    ? dynamicEvent.output
    : "result" in dynamicEvent
      ? dynamicEvent.result
      : undefined;
}

function spooledOutputMetadata(output: unknown): JsonObject | undefined {
  if (!isObject(output) || output.type !== "harness.tool_result_file" || typeof output.path !== "string") {
    return undefined;
  }

  const out: JsonObject = { path: output.path };
  if (typeof output.bytes === "number") {
    out.bytes = output.bytes;
  }
  if (typeof output.sha256 === "string") {
    out.sha256 = output.sha256;
  }
  if (typeof output.mediaType === "string") {
    out.mediaType = output.mediaType;
  }
  return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
