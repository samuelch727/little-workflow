import { jsonSchema, type ToolSet } from "ai";
import { canonicalJson } from "../harness-contract-v1/hash.js";
import * as contract from "../harness-contract-v1/harness.js";
import type { SnapshotEmitter, SnapshotToolDefinition } from "../execution-snapshot.js";
import type {
  CodeBundle,
  CodeFallbackDecision,
  CodeIO,
  CodeRunLimits,
  CodeRunner,
  CodeRunnerResult,
  CodeSchema,
  CodeToolCallResult,
  CodeToolDefinition,
  HarnessCodeExecutionSnapshot,
} from "../reviewer-code-contract.js";
import {
  codeInstallationPins,
  codeSnapshotError,
  hiddenCodeTools,
  type CodeArtifactLoader,
  type codeFileLimits,
} from "./code-snapshot.js";
import { executeWithToolBudget } from "./tool-budget.js";

type Json = contract.Json;
export type CodeToolSnapshot = HarnessCodeExecutionSnapshot<Record<string, never>>;
export type CodeToolScope = Readonly<{ snapshot: CodeToolSnapshot; sessionId: string }>;
type ToolContext = Parameters<NonNullable<ToolSet[string]["execute"]>>[1];
type Effect = SnapshotToolDefinition["effect"];
type Mode = "live" | "replay" | "shadow" | "workshop";
type Route = "model" | "code" | "fallback";

type ToolAccess = {
  route: Route;
  tool: string;
  /** The calling code tool for broker calls and raw fallbacks. */
  codeTool?: string;
} & (
  | { phase: "expose" }
  | { phase: "invoke"; input: Json }
  | { phase: "disclose"; input: Json; value: Json }
);

/** The host installs qualified adapters and binds live checks to its trusted turn scope. */
export type CodeToolInstallation = {
  runner: CodeRunner;
  /** Resolve reviewed compiler output for these exact sources and verify all entry exports. */
  loadArtifacts: CodeArtifactLoader;
  toolchain: Parameters<typeof codeInstallationPins>[0];
  policy: Parameters<typeof codeInstallationPins>[1];
  files?: Partial<ReturnType<typeof codeFileLimits>>;
  callableTools: readonly string[];
  /** Optional owner-approved, model-visible, read-only fallback per code tool. */
  fallbackTools?: Readonly<Record<string, string>>;
  limits: Omit<CodeRunLimits, "deadlineAtMs"> & { wallMs?: number };
  /** Perform the installation, deployment, principal and session or claim/attempt checks. */
  assertCurrent(scope: CodeToolScope): void | Promise<void>;
  /** Apply the current grant, host limits and disclosure policy for the actual operation. */
  authorize(scope: CodeToolScope, access: ToolAccess): boolean | Promise<boolean>;
  mode(scope: CodeToolScope): Mode | Promise<Mode>;
  /** Verify the actual operation and destination. Unverified or unknown effects are mutating. */
  classify(scope: CodeToolScope, tool: string, input: Json): Effect | Promise<Effect>;
  /** Only synthetic or recorded projections for non-live mutating and unknown effects. */
  stub?: (scope: CodeToolScope, tool: string, input: Json, signal?: AbortSignal) => Json | Promise<Json>;
  /** The host validates approved schemas and compiles pure validators. */
  compileSchema(schema: CodeSchema): (value: Json) => boolean | Promise<boolean>;
  /** Ask a runner adapter to cancel an outstanding invocation identified by its IO handle. */
  cancel?: (io: CodeIO) => void | Promise<void>;
};

export type CodeToolFailure = {
  status: "fallback";
  decision: Extract<CodeFallbackDecision, { surface: "tool" }>;
};

const MAX_BROKER_CALLS = 32;
const RAW_CALL = Symbol("harness.code.rawCall");
type RawCall = { route: "code" | "fallback"; codeTool: string; open: () => boolean };
type ScopedContext = ToolContext & { [RAW_CALL]?: RawCall };
type RawGuard = {
  isModelCall(context: ScopedContext): boolean;
  dispatch(
    name: string,
    input: unknown,
    effect: Effect,
    context: ScopedContext,
    liveHumanInput: boolean,
    execute: (checkAccess: () => Promise<void>) => unknown,
    recordEffect: (effect: Effect, stubbed: boolean) => void,
  ): Promise<unknown>;
  disclose(name: string, input: unknown, value: unknown, context: ScopedContext): Promise<void>;
};

export class InvalidCodeToolArguments extends Error {
  constructor() {
    super("Invalid installed tool arguments.");
  }
}

function callAccess(name: string, context: ScopedContext) {
  const source = context[RAW_CALL];
  return source === undefined
    ? { route: "model" as const, tool: name }
    : { route: source.route, tool: name, codeTool: source.codeTool };
}

export function codeToolAccess(
  installation: CodeToolInstallation,
  scope: CodeToolScope,
  checkManagedCurrent?: () => Promise<void>,
) {
  const current = async () => {
    await installation.assertCurrent(scope);
    await checkManagedCurrent?.();
  };
  async function allowed(access: ToolAccess) {
    await current();
    return (await installation.authorize(scope, access)) === true;
  }
  async function requireAccess(access: ToolAccess) {
    if (!(await allowed(access)))
      codeSnapshotError("Current authority refused the code tool operation.");
  }
  function open(context: ScopedContext) {
    context.abortSignal?.throwIfAborted();
    if (context[RAW_CALL]?.open() === false) codeSnapshotError("The code tool invocation has closed.");
  }
  const rawGuard: RawGuard = {
    isModelCall: (context) => context[RAW_CALL] === undefined,
    async dispatch(name, input, installedEffect, context, liveHumanInput, execute, recordEffect) {
      const value = contract.json(input);
      const access = { ...callAccess(name, context), phase: "invoke" as const, input: value };
      const checkAccess = async () => {
        await requireAccess(access);
        open(context);
      };
      await checkAccess();
      const mode = await installation.mode(scope);
      if (mode !== "live" && mode !== "replay" && mode !== "shadow" && mode !== "workshop")
        codeSnapshotError("Code tool effect mode is unavailable.");
      const declared = name === "load_skill" ? "read" : await installation.classify(scope, name, value);
      const effect =
        installedEffect === "read" && declared === "read"
          ? "read"
          : installedEffect === "write" || declared === "write"
            ? "write"
            : "unknown";
      const stub =
        effect !== "read" && mode !== "live" && context[RAW_CALL]?.route !== "fallback"
          ? installation.stub
          : undefined;
      await checkAccess();
      recordEffect(effect, stub !== undefined);
      // Only a direct call with the installed ask binding may run this live write-effect tool.
      if (effect === "read" ||
          (liveHumanInput && mode === "live" && installedEffect === "write" && declared === "write"))
        return execute(checkAccess);
      if (!stub) codeSnapshotError("The installed code tool route requires a qualified effect adapter.");
      return stub(scope, name, value, context.abortSignal);
    },
    async disclose(name, input, value, context) {
      await requireAccess({
        ...callAccess(name, context),
        phase: "disclose",
        input: contract.json(input),
        value: contract.json(value),
      });
      open(context);
    },
  };
  return { allowed, current, requireAccess, rawGuard };
}

export function installCodeToolSchemas(
  installation: CodeToolInstallation,
  definitions: readonly CodeToolDefinition[],
) {
  return definitions.map((definition) => ({
    definition,
    input: installation.compileSchema(definition.inputSchema),
    output: definition.outputSchema && installation.compileSchema(definition.outputSchema),
  }));
}

type InstalledSchemas = ReturnType<typeof installCodeToolSchemas>;
type Access = ReturnType<typeof codeToolAccess>;
type Closed = Extract<CodeRunnerResult, { status: "fallback" }>;
const deadline: Closed = {
  status: "fallback",
  reason: "deadline_exceeded",
  cancellation: "unconfirmed",
};

function runnerResult(value: unknown): CodeRunnerResult {
  const result = contract.object(contract.json(value), "/codeResult");
  if (result.status === "ok") {
    contract.object(result, "/codeResult", ["status", "value"]);
    if (Object.hasOwn(result, "value")) return { status: "ok", value: result.value as Json };
  }
  if (result.status === "fallback") {
    if (result.reason === "deadline_exceeded") {
      contract.object(result, "/codeResult", ["status", "reason", "cancellation"]);
      if (result.cancellation === "confirmed" || result.cancellation === "unconfirmed")
        return { ...deadline, cancellation: result.cancellation } as Closed;
    } else {
      contract.object(result, "/codeResult", ["status", "reason"]);
      const reasons = [
        "authorization_lost",
        "cpu_limit",
        "execution_failed",
        "invalid_input",
        "invalid_output",
        "memory_limit",
        "resource_limit",
        "result_too_large",
        "runner_unavailable",
        "tool_denied",
      ] as const;
      const reason = reasons.find((item) => item === result.reason);
      if (reason) return { status: "fallback", reason };
    }
  }
  return { status: "fallback", reason: "invalid_output" };
}

export async function assembleCodeTools(options: {
  installation: CodeToolInstallation;
  access: Access;
  scope: CodeToolScope;
  bundle: CodeBundle;
  raw: ToolSet;
  schemas: InstalledSchemas;
  emit: SnapshotEmitter;
  turnDeadline: () => number | undefined;
}) {
  const { installation, access, scope, bundle, raw, emit, turnDeadline } = options;
  const hidden = hiddenCodeTools(scope.snapshot.content.code);
  const out: ToolSet = {};
  for (const [name, definition] of Object.entries(raw)) {
    if (!hidden.has(name) && (await access.allowed({ route: "model", phase: "expose", tool: name })))
      out[name] = definition;
  }

  for (const { definition, input, output } of options.schemas) {
    const { name, description, inputSchema, file, export: exported, calls } = definition;
    if (!(await access.allowed({ route: "model", phase: "expose", tool: name }))) continue;
    out[name] = {
      description,
      inputSchema: jsonSchema(inputSchema, {
        validate: async (value) => {
          try {
            const checked = contract.json(value);
            if ((await input(checked)) === true) return { success: true, value: checked };
          } catch {
            /* Report only the schema failure. */
          }
          return { success: false, error: new Error("Invalid code tool input.") };
        },
      }),
      execute: async (rawInput: unknown, context: ToolContext) => {
        const startedAt = Date.now();
        const deadlineAtMs = Math.min(
          startedAt + (installation.limits.wallMs ?? 1000),
          turnDeadline() ?? Infinity,
        );
        const limits = Object.freeze({
          cpuMs: installation.limits.cpuMs,
          memoryBytes: installation.limits.memoryBytes,
          outputBytes: installation.limits.outputBytes,
          deadlineAtMs,
        });
        const end = new AbortController();
        const signal = context.abortSignal
          ? AbortSignal.any([context.abortSignal, end.signal])
          : end.signal;
        let open = true;
        let numberOfCalls = 0;
        let pending = 0;
        const isOpen = () => open && !signal.aborted && Date.now() < deadlineAtMs;
        const executeRaw = (
          target: string,
          nested: NonNullable<ToolSet[string]["execute"]>,
          input: unknown,
          route: RawCall["route"],
          toolCallId: string,
          check: () => boolean,
          abortSignal: AbortSignal | undefined,
        ) =>
          executeWithToolBudget(context, target, abortSignal, async (boundedSignal) => {
            const nestedContext: ScopedContext = {
              toolCallId,
              messages: [],
              context: undefined,
              ...(boundedSignal ? { abortSignal: boundedSignal } : {}),
              [RAW_CALL]: { route, codeTool: name, open: check },
            };
            return nested(input, nestedContext);
          });
        const io: CodeIO = Object.freeze({
          async callTool(target: string, args: Json): Promise<CodeToolCallResult> {
            if (!isOpen()) return { status: "error", reason: "expired" };
            const nested = Object.hasOwn(raw, target) ? raw[target] : undefined;
            if (
              !calls.includes(target) ||
              !nested?.execute ||
              nested.needsApproval ||
              ++numberOfCalls > MAX_BROKER_CALLS
            )
              return { status: "error", reason: "denied" };
            let checked: Json;
            try {
              checked = contract.json(args);
              if (contract.utf8Bytes(canonicalJson(checked)) > limits.outputBytes)
                return { status: "error", reason: "invalid_args" };
            } catch {
              return { status: "error", reason: "invalid_args" };
            }
            const id = `${context.toolCallId}/code/${numberOfCalls}`;
            pending++;
            try {
              const value = await executeRaw(
                target,
                nested.execute,
                checked,
                "code",
                id,
                isOpen,
                signal,
              );
              if (!isOpen()) return { status: "error", reason: "expired" };
              const checkedValue = contract.json(value);
              if (contract.utf8Bytes(canonicalJson(checkedValue)) > limits.outputBytes)
                return { status: "error", reason: "unavailable" };
              return { status: "ok", value: checkedValue };
            } catch (error) {
              if (!isOpen()) return { status: "error", reason: "expired" };
              return {
                status: "error",
                reason: error instanceof InvalidCodeToolArguments ? "invalid_args" : "denied",
              };
            } finally {
              pending--;
            }
          },
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        let callStarted = false;
        const expire = () => {
          open = false;
          end.abort();
          if (callStarted && installation.cancel)
            void Promise.resolve()
              .then(() => installation.cancel!(io))
              .catch(() => undefined);
        };
        const run = async (): Promise<CodeRunnerResult> => {
          let checked: Json;
          try {
            checked = contract.json(rawInput);
            if ((await input(checked)) !== true) return { status: "fallback", reason: "invalid_input" };
          } catch {
            return { status: "fallback", reason: "invalid_input" };
          }
          try {
            await access.requireAccess({ route: "model", phase: "invoke", tool: name, input: checked });
          } catch {
            return { status: "fallback", reason: "authorization_lost" };
          }
          if (!isOpen()) return deadline;
          let returned: unknown;
          try {
            callStarted = true;
            returned = await installation.runner.run(
              bundle,
              { file, export: exported },
              checked,
              io,
              limits,
            );
          } catch {
            return { status: "fallback", reason: "execution_failed" };
          } finally {
            open = false;
            if (pending) end.abort();
          }
          if (pending) return { status: "fallback", reason: "execution_failed" };
          if (Date.now() >= deadlineAtMs || context.abortSignal?.aborted) return deadline;
          try {
            const result = runnerResult(returned);
            if (result.status === "fallback") return result;
            if (contract.utf8Bytes(canonicalJson(result.value)) > limits.outputBytes)
              return { status: "fallback", reason: "result_too_large" };
            if (output && (await output(result.value)) !== true)
              return { status: "fallback", reason: "invalid_output" };
            try {
              await access.requireAccess({
                route: "model",
                phase: "disclose",
                tool: name,
                input: checked,
                value: result.value,
              });
            } catch {
              return { status: "fallback", reason: "authorization_lost" };
            }
            return Date.now() < deadlineAtMs && !context.abortSignal?.aborted ? result : deadline;
          } catch {
            return { status: "fallback", reason: "invalid_output" };
          }
        };
        let result: CodeRunnerResult;
        try {
          if (signal.aborted || Date.now() >= deadlineAtMs) result = deadline;
          else {
            const stopped = new Promise<Closed>((resolve) => {
              onAbort = () => {
                expire();
                resolve(deadline);
              };
              context.abortSignal?.addEventListener("abort", onAbort, { once: true });
              timer = setTimeout(onAbort, Math.max(0, deadlineAtMs - Date.now()));
            });
            result = await Promise.race([stopped, run()]);
          }
        } finally {
          open = false;
          end.abort();
          clearTimeout(timer);
          if (onAbort) context.abortSignal?.removeEventListener("abort", onAbort);
        }
        let fallbackValue: { value: Json } | undefined;
        if (
          result.status === "fallback" &&
          result.reason !== "authorization_lost" &&
          result.reason !== "invalid_input"
        ) {
          const target = installation.fallbackTools?.[name];
          const fallback = target === undefined ? undefined : raw[target];
          if (
            target !== undefined &&
            Object.hasOwn(out, target) &&
            !hidden.has(target) &&
            fallback?.execute &&
            !fallback.needsApproval &&
            !context.abortSignal?.aborted
          ) {
            try {
              const fallbackSignal = AbortSignal.timeout(installation.limits.wallMs ?? 1000);
              const abortSignal = context.abortSignal
                ? AbortSignal.any([context.abortSignal, fallbackSignal])
                : fallbackSignal;
              const value = contract.json(
                await executeRaw(
                  target,
                  fallback.execute,
                  rawInput,
                  "fallback",
                  `${context.toolCallId}/fallback`,
                  () => !abortSignal.aborted,
                  abortSignal,
                ),
              );
              if (
                contract.utf8Bytes(canonicalJson(value)) <= limits.outputBytes &&
                (!output || (await output(value)) === true) &&
                !abortSignal.aborted
              )
                fallbackValue = { value };
            } catch {
              /* The raw route is unavailable or unauthorized. */
            }
          }
        }
        await emit({
          type: "harness.snapshot.code_run",
          metadata: {
            bundleHash: bundle.hash,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: result.status,
            ...(result.status === "fallback" ? { reason: result.reason } : {}),
          },
        });
        if (result.status === "ok") return result.value;
        const decision = {
          surface: "tool",
          path: fallbackValue ? "raw_tool" : "fail_closed",
          reason: result.reason,
        } satisfies CodeToolFailure["decision"];
        if (decision.path === "raw_tool" && fallbackValue) return fallbackValue.value;
        return { status: "fallback", decision } satisfies CodeToolFailure;
      },
    };
  }
  return out;
}
