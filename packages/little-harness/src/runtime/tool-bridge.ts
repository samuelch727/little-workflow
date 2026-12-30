import { asSchema, type ToolSet } from "ai";
import { canonicalJson } from "../events/durability.js";
import { combineToolSignals } from "../execution/tool-budget.js";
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
import { callerMessages } from "./step-tools.js";
import { READ_TOOL_RESULT } from "./tool-result-reader.js";
import { errorFromReplayEnvelope, unspooledToolResult, wrapToolsWithHarnessContext } from "./tools.js";

const RUNTIME_TOOL_NO_ARGS = { type: "harness.runtime_tool.no_args" } as const;

/**
 * The tool proxy an execution environment calls out to: `invokeTool(name, argsJson) → JSON`.
 * The serialized signature is deliberate — it is the managed-agents boundary where sandbox
 * code (in-process, subprocess, or remote) reaches configured harness tools without ever
 * holding tool implementations or credentials. Replay short-circuiting, durable call
 * identity (callIndex per canonical args+scope), and harness.tool_call.* emission all live
 * behind this interface.
 *
 * Input is checked against the tool's `inputSchema`, as it is for a call the model makes. A long
 * result reaches the script whole: only the model's own context gets the shortened stand-in.
 */
export type RuntimeToolBridge = {
  /** The tools a script can call. A tool with `needsApproval` is left out and refuses the call. */
  readonly toolNames: readonly string[];
  /** `signal` stops this call only, for example when the command that made it was cancelled. */
  invokeTool(path: string, argsJson: string, signal?: AbortSignal): Promise<string>;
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
  const toolNames = bridgeToolEntries
    .filter(([, harnessTool]) => !requiresApproval(harnessTool))
    .map(([name]) => name);
  if (toolNames.length === 0) {
    return undefined;
  }

  const bridgeTools = Object.fromEntries(bridgeToolEntries) as ToolSet;
  const tools = wrapToolsWithHarnessContext(bridgeTools, options.toolContext);
  const callIndexes = new Map<string, number>();

  return {
    toolNames,
    async invokeTool(path, argsJson, signal) {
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
        return serializeRuntimeToolResult(await unspooledToolResult(replay.result, options.toolContext));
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
        if (requiresApproval(harnessTool)) {
          throw new HarnessInputError(
            `${path} needs a person's approval, so a script can't call it. Call ${path} directly.`,
            { toolName: path },
          );
        }
        const input = await validatedToolInput(path, harnessTool, parsedArgs.executeInput);
        signal?.throwIfAborted();
        const result = await execute(input, {
          toolCallId: executionToolCallId,
          messages: callerMessages(),
          abortSignal: combineToolSignals(options.abortSignal, signal),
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
        return serializeRuntimeToolResult(await unspooledToolResult(result, options.toolContext));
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
  return name !== "bash" && name !== READ_TOOL_RESULT && isValidRuntimeToolPath(name) && hasExecuteFunction(harnessTool);
}

function hasExecuteFunction(value: unknown): value is { execute: (...args: unknown[]) => unknown } {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).execute === "function";
}

/** Nobody can answer an approval request in the middle of a script. */
function requiresApproval(harnessTool: unknown): boolean {
  const needsApproval = (harnessTool as { needsApproval?: unknown } | undefined)?.needsApproval;
  return needsApproval !== undefined && needsApproval !== false;
}

/** The AI SDK checks a call the model makes; nothing else checks one a script makes. */
async function validatedToolInput(toolName: string, harnessTool: ToolSet[string] | undefined, input: unknown): Promise<unknown> {
  const inputSchema = harnessTool?.inputSchema;
  const validate = inputSchema === undefined ? undefined : asSchema(inputSchema).validate;
  if (validate === undefined) return input === undefined ? {} : input;
  let checked = await validate(input);
  if (checked.success) return checked.value;
  if (input === undefined) {
    // `tools.list()` means "no arguments", which most schemas spell `{}`.
    const empty = await validate({});
    if (empty.success) return empty.value;
    checked = empty;
  }
  throw new HarnessInputError(`Invalid input for ${toolName}: ${inputIssues(checked.error)}`, { toolName });
}

function inputIssues(error: Error): string {
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues) || issues.length === 0) return error.message;
  return issues.map((issue: { path?: unknown; message?: unknown }) => {
    const path = Array.isArray(issue.path) ? issue.path.map(String).join(".") : "";
    return path === "" ? String(issue.message) : `${path}: ${String(issue.message)}`;
  }).join("; ");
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
    // The command whose script made the call, so a trace can show the call below it.
    metadata: { ...eventData.metadata, ...(event.scope?.parentToolCallId === undefined ? {} : { parentToolCallId: event.scope.parentToolCallId }) },
  });
}


function runtimeToolInput(input: unknown): unknown {
  const args = input as RuntimeToolDurableArgs | undefined;
  return args?.type === "harness.runtime_tool.args" ? args.value : undefined;
}
