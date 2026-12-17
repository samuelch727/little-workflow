import type { ToolSet } from "ai";
import { canonicalJson } from "../events/durability.js";
import { toolCallEventData } from "../execution/tool-events.js";
import { mcpToolMetadata } from "../mcp-tool-metadata.js";
import { HarnessInputError } from "../errors.js";
import { createEventId } from "../ids.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";
import type {
  FileWriter,
  HarnessEvent,
  HarnessEventInput,
  HarnessRuntimeToolReplay,
  HarnessToolExecutionContext,
  JsonObject,
} from "../types.js";
import { errorFromReplayEnvelope, wrapToolsWithHarnessContext } from "./tools.js";

const RUNTIME_TOOL_NO_ARGS = { type: "harness.runtime_tool.no_args" } as const;

/**
 * The tool proxy an execution environment calls out to: `invokeTool(name, argsJson) → JSON`.
 * The serialized signature is deliberate — it is the managed-agents boundary where sandbox
 * code (in-process, subprocess, or remote) reaches configured harness tools without ever
 * holding tool implementations or credentials. Replay short-circuiting, durable call
 * identity (callIndex per canonical args+scope), and harness.tool_call.* emission all live
 * behind this interface.
 */
export type RuntimeToolBridge = {
  readonly toolNames: readonly string[];
  invokeTool(path: string, argsJson: string): Promise<string>;
};

export type RuntimeToolBridgeOptions<TExtraBody = unknown> = {
  tools: ToolSet;
  toolContext: HarnessToolExecutionContext<TExtraBody>;
  runtimeToolReplay?: HarnessRuntimeToolReplay;
  emit?: (event: HarnessEventInput) => Promise<HarnessEvent | void>;
  files: FileWriter;
  traceOptions: ResolvedHarnessTraceOptions;
  runtimeScope?: () => JsonObject | undefined;
  abortSignal?: AbortSignal;
};

type ParsedRuntimeToolArgs = {
  executeInput: unknown;
  durableArgs: RuntimeToolDurableArgs;
};

type RuntimeToolDurableArgs =
  | { type: "harness.runtime_tool.args"; value: unknown }
  | { type: "harness.runtime_tool.no_args" };

export function createRuntimeToolBridge<TExtraBody = unknown>(
  options: RuntimeToolBridgeOptions<TExtraBody>,
): RuntimeToolBridge | undefined {
  const bridgeToolEntries = Object.entries(options.tools)
    .filter(([name, harnessTool]) => isExposedRuntimeTool(name, harnessTool))
    .sort(([left], [right]) => left.localeCompare(right));
  const toolNames = bridgeToolEntries.map(([name]) => name);
  if (toolNames.length === 0) {
    return undefined;
  }

  const bridgeTools = Object.fromEntries(bridgeToolEntries) as ToolSet;
  const tools = wrapToolsWithHarnessContext(bridgeTools, options.toolContext);
  const callIndexes = new Map<string, number>();

  return {
    toolNames,
    async invokeTool(path, argsJson) {
      validateRuntimeToolPath(path);

      const scope = options.runtimeScope?.();
      let parsedArgs: ParsedRuntimeToolArgs;
      let callIndex = 1;
      try {
        parsedArgs = parseRuntimeToolArgs(argsJson);
        callIndex = nextCallIndex(callIndexes, path, parsedArgs.durableArgs, scope);
      } catch (cause) {
        const error = new Error(`Invalid JSON for runtime tool ${path}`);
        const toolCallId = createEventId();
        await emitToolCallEvent(options, {
          type: "harness.tool_call.failed",
          toolName: path,
          toolCallId,
          input: undefined,
          callIndex,
          scope,
          success: false,
          startedAt: Date.now(),
          error: Object.assign(error, { cause }),
        });
        throw error;
      }

      const harnessTool = Object.hasOwn(tools, path) ? tools[path] : undefined;
      const execute = harnessTool?.execute;
      if (typeof execute !== "function") {
        const toolCallId = createEventId();
        const startedAt = Date.now();
        await emitToolCallEvent(options, {
          type: "harness.tool_call.started",
          toolName: path,
          toolCallId,
          input: parsedArgs.durableArgs,
          callIndex,
          scope,
        });
        const error = new Error(`Unknown runtime tool: ${path}`);
        await emitToolCallEvent(options, {
          type: "harness.tool_call.failed",
          toolName: path,
          toolCallId,
          input: parsedArgs.durableArgs,
          callIndex,
          scope,
          success: false,
          startedAt,
          error,
        });
        throw error;
      }

      const replay = options.runtimeToolReplay?.find({
        caller: "runtime",
        toolName: path,
        args: parsedArgs.durableArgs,
        callIndex,
        ...(scope === undefined ? {} : { scope }),
      });
      if (replay?.kind === "completed") {
        return serializeRuntimeToolResult(replay.result);
      }
      if (replay?.kind === "failed") {
        throw errorFromReplayEnvelope(replay.error);
      }

      const executionToolCallId = replay?.kind === "inflight" ? replay.callId : createEventId();
      const startedAt = Date.now();
      await emitToolCallEvent(options, {
        type: "harness.tool_call.started",
        toolName: path,
        toolCallId: executionToolCallId,
        input: parsedArgs.durableArgs,
        callIndex,
        scope,
      });
      try {
        if (options.toolContext.turnToolGate !== undefined && harnessTool?.needsApproval !== undefined && harnessTool.needsApproval !== false) {
          throw new HarnessInputError("Runtime tool requires approval.", { toolName: path });
        }
        const result = await execute(parsedArgs.executeInput, {
          toolCallId: executionToolCallId,
          abortSignal: options.abortSignal,
        } as Parameters<typeof execute>[1]);
        await emitToolCallEvent(options, {
          type: "harness.tool_call.succeeded",
          toolName: path,
          toolCallId: executionToolCallId,
          input: parsedArgs.durableArgs,
          callIndex,
          scope,
          success: true,
          startedAt,
          result,
        });
        return serializeRuntimeToolResult(result);
      } catch (error) {
        await emitToolCallEvent(options, {
          type: "harness.tool_call.failed",
          toolName: path,
          toolCallId: executionToolCallId,
          input: parsedArgs.durableArgs,
          callIndex,
          scope,
          success: false,
          startedAt,
          error,
        });
        throw error;
      }
    },
  };
}

function validateRuntimeToolPath(path: string): void {
  if (!isValidRuntimeToolPath(path)) {
    throw new Error(`Invalid runtime tool path: ${path}`);
  }
}

function isValidRuntimeToolPath(path: string): boolean {
  return path.trim().length > 0 && !path.includes(".") && !path.includes("/");
}

function isExposedRuntimeTool(name: string, harnessTool: unknown): boolean {
  return name !== "bash" && isValidRuntimeToolPath(name) && hasExecuteFunction(harnessTool);
}

function hasExecuteFunction(value: unknown): value is { execute: (...args: unknown[]) => unknown } {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).execute === "function";
}

function parseRuntimeToolArgs(argsJson: string): ParsedRuntimeToolArgs {
  if (argsJson.trim().length === 0) {
    return {
      executeInput: undefined,
      durableArgs: RUNTIME_TOOL_NO_ARGS,
    };
  }
  const input = JSON.parse(argsJson);
  return {
    executeInput: input,
    durableArgs: {
      type: "harness.runtime_tool.args",
      value: cloneJsonValue(input),
    },
  };
}

function cloneJsonValue(value: unknown): unknown {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function nextCallIndex(
  callIndexes: Map<string, number>,
  toolName: string,
  input: unknown,
  scope: JsonObject | undefined,
): number {
  const key = canonicalJson({
    toolName,
    input,
    ...(scope === undefined ? {} : { scope }),
  });
  const next = (callIndexes.get(key) ?? 0) + 1;
  callIndexes.set(key, next);
  return next;
}

function serializeRuntimeToolResult(result: unknown): string {
  return result === undefined ? "" : JSON.stringify(result);
}

async function emitToolCallEvent<TExtraBody>(
  options: RuntimeToolBridgeOptions<TExtraBody>,
  event: {
    type: "harness.tool_call.started" | "harness.tool_call.succeeded" | "harness.tool_call.failed";
    toolName: string;
    toolCallId: string;
    input: unknown;
    callIndex: number;
    scope?: JsonObject | undefined;
    success?: boolean;
    startedAt?: number;
    result?: unknown;
    error?: unknown;
  },
): Promise<void> {
  const eventData = await toolCallEventData(
    {
      caller: "runtime",
      toolCall: {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input,
      },
      mcp: mcpToolMetadata(options.tools, event.toolName, runtimeToolInput(event.input)),
      gate: event.success === undefined ? undefined : options.toolContext.turnToolGate?.trace(event.toolCallId),
      callIndex: event.callIndex,
      ...(event.scope === undefined ? {} : { scope: event.scope }),
      ...(event.success === undefined ? {} : { success: event.success }),
      ...(event.startedAt === undefined ? {} : { durationMs: Date.now() - event.startedAt }),
      ...(Object.hasOwn(event, "result") ? { result: event.result } : {}),
      ...(Object.hasOwn(event, "error") ? { error: event.error } : {}),
    },
    options.files,
    options.traceOptions,
  );
  await options.emit?.({
    type: event.type,
    occurrenceId: event.toolCallId,
    payload: eventData.payload,
    metadata: eventData.metadata,
  });
}


function runtimeToolInput(input: unknown): unknown {
  const args = input as RuntimeToolDurableArgs | undefined;
  return args?.type === "harness.runtime_tool.args" ? args.value : undefined;
}
