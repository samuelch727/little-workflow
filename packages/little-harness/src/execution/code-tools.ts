import { jsonSchema, type ToolSet } from "ai";
import { canonicalJson } from "../harness-contract-v1/hash.js";
import * as contract from "../harness-contract-v1/harness.js";
import type { SnapshotEmitter, SnapshotToolDefinition } from "../execution-snapshot.js";
import type { CheckAccess, SnapshotCapabilityUse } from "../snapshot-capabilities.js";
import { DEFAULT_CODE_WALL_MS } from "../reviewer-code-limits.js";
import type {
  CodeBundle,
  CodeEntryPoint,
  CodeFallbackDecision,
  LegacyCodeIO,
  Format3CodeExecutionSnapshot,
  CodeRunFailure,
  CodeRunLimits,
  CodeRunner,
  CodeRunnerResult,
  CodeSchema,
  CodeToolCallResult,
  CodeToolDefinition,
  LegacyHarnessCodeExecutionSnapshot,
} from "../reviewer-code-contract.js";
import {
  codeInstallationPins,
  codeSnapshotError,
  hiddenCodeTools,
  type CodeArtifactLoader,
  type codeFileLimits,
} from "./code-snapshot.js";
import { openCodeInvocation, prepareCodeInvocation, type ReviewerCodeFormat3Installation, type ReviewerCodeInvocation } from "./code-agent-broker.js";
import { CodeFlowError } from "../code-flow/run.js";
import { executeWithToolBudget } from "./tool-budget.js";
import { createCodeInvocationWall } from "./code-invocation-wall.js";
import { runCodeHookHostPhase, type CodeHookHostIO, type RunCodeHookHostPhase } from "./code-hook-host-phase.js";

type Json = contract.Json;
export type CodeToolSnapshot = LegacyHarnessCodeExecutionSnapshot<Record<string, never>> | Format3CodeExecutionSnapshot;
export type CodeToolScope = Readonly<{ snapshot: CodeToolSnapshot; sessionId: string }>;
type ToolContext = Parameters<NonNullable<ToolSet[string]["execute"]>>[1];
type Effect = SnapshotToolDefinition["effect"];
type Mode = "live" | "replay" | "shadow" | "workshop";
type Route = "model" | "code" | "fallback";

/** The managed host owns the live checks before and after every call through its broker. */
export type ManagedCodeToolAuthority = Readonly<{
  timeoutMs: number;
  prepareRun(request: Readonly<{ bundle: CodeBundle; entry: CodeEntryPoint; tool: string }>, io: CodeHookHostIO): Promise<{
    run(input: Json, broker: LegacyCodeIO, limits: CodeRunLimits, signal: AbortSignal): Promise<CodeRunnerResult>;
    assertCurrent(io: CodeHookHostIO): Promise<void>;
    close(): void;
  }>;
}>;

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
  format3?: ReviewerCodeFormat3Installation;
  policy: Parameters<typeof codeInstallationPins>[1];
  files?: Partial<ReturnType<typeof codeFileLimits>>;
  callableTools: readonly string[];
  /** Optional owner-approved, model-visible, read-only fallback per code tool. */
  fallbackTools?: Readonly<Record<string, string>>;
  limits: Omit<CodeRunLimits, "deadlineAtMs"> & { wallMs?: number };
  /** Perform the installation, deployment, principal and session or claim/attempt checks. */
  assertCurrent(scope: CodeToolScope, io?: CodeHookHostIO): void | Promise<void>;
  /** The installed capability check covers the same live authority as assertCurrent, so the SDK asks only the first. */
  useManagedCapabilityAuthority?: true;
  /** Opt in for the qualified native-only managed tool profile. authorize remains the installed route policy. */
  managedToolAuthority?: ManagedCodeToolAuthority;
  /** Apply the current grant, host limits and disclosure policy for the actual operation. */
  authorize(scope: CodeToolScope, access: ToolAccess, io?: CodeHookHostIO): boolean | Promise<boolean>;
  mode(scope: CodeToolScope, io?: CodeHookHostIO): Mode | Promise<Mode>;
  /** Verify the actual operation and destination. Unverified or unknown effects are mutating. */
  classify(scope: CodeToolScope, tool: string, input: Json, io?: CodeHookHostIO): Effect | Promise<Effect>;
  /** Only synthetic or recorded projections for non-live mutating and unknown effects. */
  stub?: (scope: CodeToolScope, tool: string, input: Json, signal?: AbortSignal) => Json | Promise<Json>;
  /** The host validates approved schemas and compiles pure validators. */
  compileSchema(schema: CodeSchema): (value: Json) => boolean | Promise<boolean>;
  /** Ask a runner adapter to cancel an outstanding invocation identified by its IO handle. */
  cancel?: (io: LegacyCodeIO) => void | Promise<void>;
};

export type CodeToolFailure = {
  status: "fallback";
  decision: Extract<CodeFallbackDecision, { surface: "tool" }>;
};

const MAX_BROKER_CALLS = 32;
// SDK turns may omit a deadline. Keep the existing short window for a raw tool
// in that case, since it runs as host code and cannot be forcibly terminated.
const RAW_FALLBACK_WITHOUT_TURN_DEADLINE_MS = 1_000;
const RAW_CALL = Symbol("harness.code.rawCall");
type RawCall = { route: "code" | "fallback"; codeTool?: string; open: () => boolean; managed?: true };
type ScopedContext = ToolContext & { [RAW_CALL]?: RawCall };
type RawGuard = {
  isModelCall(context: ScopedContext): boolean;
  dispatch(
    name: string,
    input: unknown,
    effect: Effect,
    context: ScopedContext,
    liveHumanInput: boolean,
    attachedMemorySave: boolean,
    execute: (checkAccess: CheckAccess) => unknown,
    recordEffect: (effect: Effect, stubbed: boolean) => void,
  ): Promise<unknown>;
  disclose(name: string, input: unknown, value: unknown, context: ScopedContext, uses?: readonly SnapshotCapabilityUse[]): Promise<void>;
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
    : { route: source.route, tool: name, ...(source.codeTool === undefined ? {} : { codeTool: source.codeTool }) };
}

export function codeToolAccess(
  installation: CodeToolInstallation,
  scope: CodeToolScope,
  checkManagedCurrent?: (signal?: AbortSignal, uses?: readonly SnapshotCapabilityUse[]) => Promise<void>,
  hostPhase?: RunCodeHookHostPhase,
  boundaryAuthority = false,
  managedTools = false,
) {
  // The qualified managed host uses the same live authority for both checks.
  const sameAuthority = managedTools || (installation.useManagedCapabilityAuthority === true && checkManagedCurrent !== undefined &&
    (hostPhase === undefined || !scope.snapshot.content.code.tools.length));
  const current = async (signal?: AbortSignal, uses?: readonly SnapshotCapabilityUse[]) => {
    if (!sameAuthority) {
      if (hostPhase) await hostPhase(io => installation.assertCurrent(scope, io), signal);
      else await installation.assertCurrent(scope);
    }
    await checkManagedCurrent?.(signal, uses);
  };
  async function allowed(access: ToolAccess, signal?: AbortSignal, live = true, uses?: readonly SnapshotCapabilityUse[]) {
    // Exposing a tool in the internal catalog is preparation. The model dispatch
    // still checks the whole managed scope immediately before sending that catalog.
    if (uses?.length || (live && (!boundaryAuthority || access.phase !== "expose"))) await current(signal, uses);
    const decision = hostPhase
      ? await hostPhase(io => installation.authorize(scope, access, io), signal)
      : await installation.authorize(scope, access);
    return decision === true;
  }
  async function requireAccess(access: ToolAccess, signal?: AbortSignal, live = true, uses?: readonly SnapshotCapabilityUse[]) {
    if (!(await allowed(access, signal, live, uses)))
      codeSnapshotError("Current authority refused the code tool operation.");
  }
  function open(context: ScopedContext) {
    context.abortSignal?.throwIfAborted();
    if (context[RAW_CALL]?.open() === false) codeSnapshotError("The code tool invocation has closed.");
  }
  const rawGuard: RawGuard = {
    isModelCall: (context) => context[RAW_CALL] === undefined,
    async dispatch(name, input, installedEffect, context, liveHumanInput, attachedMemorySave, execute, recordEffect) {
      const value = contract.json(input);
      const access = { ...callAccess(name, context), phase: "invoke" as const, input: value };
      const checkAccess = async (uses?: readonly SnapshotCapabilityUse[]) => {
        await requireAccess(access, context.abortSignal, context[RAW_CALL]?.managed !== true, uses);
        open(context);
      };
      if (!boundaryAuthority) await checkAccess();
      const mode = hostPhase
        ? await hostPhase(io => installation.mode(scope, io), context.abortSignal)
        : await installation.mode(scope);
      if (mode !== "live" && mode !== "replay" && mode !== "shadow" && mode !== "workshop")
        codeSnapshotError("Code tool effect mode is unavailable.");
      const declared = name === "load_skill" ? "read" : hostPhase
        ? await hostPhase(io => installation.classify(scope, name, value, io), context.abortSignal)
        : await installation.classify(scope, name, value);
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
      // Attached memory writes belong to the answering model's private checkout.
      const liveWrite = mode === "live" && installedEffect === "write" && declared === "write";
      if (effect === "read" ||
          (liveWrite && (liveHumanInput || (attachedMemorySave && context[RAW_CALL] === undefined))))
        return execute(checkAccess);
      if (!stub) codeSnapshotError("The installed code tool route requires a qualified effect adapter.");
      return stub(scope, name, value, context.abortSignal);
    },
    async disclose(name, input, value, context, uses) {
      await requireAccess({
        ...callAccess(name, context),
        phase: "disclose",
        input: contract.json(input),
        value: contract.json(value),
      }, context.abortSignal, context[RAW_CALL]?.managed !== true, uses);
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
  turnIdentity?: (() => { turnId: string; runId: string } | undefined) | undefined;
  managed?: ManagedCodeToolAuthority;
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
        const { managed } = options;
        const hostPhase = managed && (<T>(operation: (io: CodeHookHostIO) => T | Promise<T>) => runCodeHookHostPhase(
          Math.min(Date.now() + managed.timeoutMs, turnDeadline() ?? Infinity), context.abortSignal, operation,
        ));
        const entry = { file, export: exported };
        async function checkedInput(): Promise<Json> {
          const checked = contract.json(rawInput);
          if ((await input(checked)) !== true) throw new InvalidCodeToolArguments();
          return checked;
        }
        let prepared: { input: Json; invocation: Awaited<ReturnType<ManagedCodeToolAuthority["prepareRun"]>> } | undefined;
        let preflightFailure: CodeRunnerResult | undefined;
        if (managed && hostPhase) {
          try {
            prepared = await hostPhase(async (hostIO) => {
              let checked: Json;
              try { checked = await checkedInput(); }
              catch { throw new InvalidCodeToolArguments(); }
              await access.requireAccess({ route: "model", phase: "invoke", tool: name, input: checked }, hostIO.signal, false);
              hostIO.signal.throwIfAborted();
              return { input: checked, invocation: await managed.prepareRun({ bundle, entry, tool: name }, hostIO) };
            });
          } catch (error) {
            preflightFailure = { status: "fallback", reason: error instanceof InvalidCodeToolArguments ? "invalid_input" : "authorization_lost" };
          }
        }
        const startedAt = Date.now();
        const wallMs = installation.limits.wallMs ?? DEFAULT_CODE_WALL_MS;
        const ownerDeadline = turnDeadline();
        const deadlineAtMs = Math.min(startedAt + wallMs, ownerDeadline ?? Infinity);
        const wall = scope.snapshot.format === 3
          ? createCodeInvocationWall(startedAt + wallMs, ownerDeadline, context.abortSignal)
          : undefined;
        const limits = Object.freeze({
          cpuMs: installation.limits.cpuMs,
          memoryBytes: installation.limits.memoryBytes,
          outputBytes: installation.limits.outputBytes,
          deadlineAtMs,
        });
        const end = new AbortController();
        const deadlineSignal = wall?.timing.signal ?? context.abortSignal;
        const signal = deadlineSignal ? AbortSignal.any([deadlineSignal, end.signal]) : end.signal;
        const hasTime = () => wall ? wall.timing.remainingMs() > 0 : Date.now() < deadlineAtMs;
        let open = true;
        let numberOfCalls = 0;
        let numberOfChildCalls = 0;
        let pending = 0;
        const isOpen = () => open && !signal.aborted && hasTime();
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
              [RAW_CALL]: { route, codeTool: name, open: check, ...(prepared && route === "code" ? { managed: true } : {}) },
            };
            return nested(input, nestedContext);
          });
        async function callRaw(target: string, args: Json, childSignal?: AbortSignal): Promise<CodeToolCallResult> {
          const callSignal = childSignal ? AbortSignal.any([signal, childSignal]) : signal;
          const callOpen = () => isOpen() && !callSignal.aborted;
          if (!callOpen()) return { status: "error", reason: "expired" };
          const nested = Object.hasOwn(raw, target) ? raw[target] : undefined;
          if (!calls.includes(target) || !nested?.execute || nested.needsApproval ||
              (childSignal === undefined && ++numberOfCalls > MAX_BROKER_CALLS))
            return { status: "error", reason: "denied" };
          const execute = nested.execute;
          let checked: Json;
          try {
            checked = contract.json(args);
            if (childSignal === undefined && contract.utf8Bytes(canonicalJson(checked)) > limits.outputBytes)
              return { status: "error", reason: "invalid_args" };
          } catch {
            return { status: "error", reason: "invalid_args" };
          }
          pending++;
          try {
            const id = childSignal
              ? `${context.toolCallId}/agent/${++numberOfChildCalls}`
              : `${context.toolCallId}/code/${numberOfCalls}`;
            const value = await executeRaw(target, execute, checked, "code", id, callOpen, callSignal);
            if (!callOpen()) return { status: "error", reason: "expired" };
            const checkedValue = contract.json(value);
            if (childSignal === undefined && contract.utf8Bytes(canonicalJson(checkedValue)) > limits.outputBytes)
              return { status: "error", reason: "unavailable" };
            return { status: "ok", value: checkedValue };
          } catch (error) {
            if (!callOpen()) return { status: "error", reason: "expired" };
            return { status: "error", reason: error instanceof InvalidCodeToolArguments ? "invalid_args" : "denied" };
          } finally {
            pending--;
          }
        }
        const io: LegacyCodeIO = Object.freeze({ callTool: (target: string, args: Json) => callRaw(target, args) });
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        let callStarted = false;
        let format3Invocation: Awaited<ReturnType<typeof openCodeInvocation>> | undefined;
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
            checked = prepared ? prepared.input : await checkedInput();
          } catch {
            return { status: "fallback", reason: "invalid_input" };
          }
          try {
            if (!prepared) await access.requireAccess({ route: "model", phase: "invoke", tool: name, input: checked }, signal);
          } catch {
            return { status: "fallback", reason: "authorization_lost" };
          }
          if (!isOpen()) return deadline;
          let returned: unknown;
          try {
            callStarted = true;
            if (scope.snapshot.format === 3) {
              const parent = options.turnIdentity?.();
              if (!installation.runner.runFormat3 || !parent || !wall)
                return { status: "fallback", reason: "runner_unavailable" };
              const store = installation.format3?.invocations;
              const assertCurrent = async () => {
                if (!isOpen()) throw new Error("Code tool invocation has expired.");
                await access.requireAccess({ route: "model", phase: "invoke", tool: name, input: checked }, signal);
              };
              const invocation = await prepareCodeInvocation({
                snapshot: scope.snapshot,
                sessionId: scope.sessionId,
                ...parent,
                invocationId: context.toolCallId,
                toolCallId: context.toolCallId,
                door: "code_tool",
                entry: Object.freeze(entry),
                calls,
                signal,
                ownerSignal: context.abortSignal,
                assertCurrent,
              }, checked, store);
              format3Invocation = await openCodeInvocation(invocation, definition, installation.compileSchema.bind(installation),
                installation.format3?.agents, io.callTool, callRaw, wall.admitAgent, store);
              if (!isOpen()) {
                format3Invocation.close();
                return deadline;
              }
              const result = runnerResult(await installation.runner.runFormat3(
                bundle, entry, checked, format3Invocation.broker, limits, wall.timing, invocation.inputs,
              ));
              if (result.status === "ok") await format3Invocation.seal();
              returned = result;
            } else {
              returned = prepared
                ? await prepared.invocation.run(checked, io, limits, signal)
                : await installation.runner.run(bundle, entry, checked, io, limits);
            }
          } catch {
            return { status: "fallback", reason: "execution_failed" };
          } finally {
            open = false;
            if (pending) end.abort();
          }
          if (pending || format3Invocation?.hasPending()) return { status: "fallback", reason: "execution_failed" };
          if (!hasTime() || deadlineSignal?.aborted) return deadline;
          try {
            const result = runnerResult(returned);
            if (result.status === "fallback") return result;
            if (contract.utf8Bytes(canonicalJson(result.value)) > limits.outputBytes)
              return { status: "fallback", reason: "result_too_large" };
            if (output && (await output(result.value)) !== true)
              return { status: "fallback", reason: "invalid_output" };
            try {
              if (!prepared) await access.requireAccess({
                route: "model",
                phase: "disclose",
                tool: name,
                input: checked,
                value: result.value,
              });
            } catch {
              return { status: "fallback", reason: "authorization_lost" };
            }
            return hasTime() && !deadlineSignal?.aborted ? result : deadline;
          } catch {
            return { status: "fallback", reason: "invalid_output" };
          }
        };
        let result: CodeRunnerResult;
        try {
          if (preflightFailure) result = preflightFailure;
          else if (signal.aborted || !hasTime()) result = deadline;
          else {
            const stopped = new Promise<Closed>((resolve) => {
              onAbort = () => {
                expire();
                resolve(deadline);
              };
              deadlineSignal?.addEventListener("abort", onAbort, { once: true });
              if (!wall) timer = setTimeout(onAbort, Math.max(0, deadlineAtMs - Date.now()));
            });
            result = await Promise.race([stopped, run()]);
          }
        } finally {
          open = false;
          end.abort();
          format3Invocation?.close();
          clearTimeout(timer);
          if (onAbort) deadlineSignal?.removeEventListener("abort", onAbort);
          wall?.close();
        }
        if (prepared && hostPhase) {
          try {
            if (result.status === "ok") {
              const { value } = result;
              const { input: checked, invocation } = prepared;
              await hostPhase(async (hostIO) => {
                await access.requireAccess({ route: "model", phase: "disclose", tool: name, input: checked, value }, hostIO.signal, false);
                hostIO.signal.throwIfAborted();
                await invocation.assertCurrent(hostIO);
              });
            }
          } catch {
            result = { status: "fallback", reason: "authorization_lost" };
          } finally {
            prepared.invocation.close();
          }
        }
        let fallbackValue: { value: Json } | undefined;
        if (
          result.status === "fallback" &&
          result.reason !== "authorization_lost" &&
          result.reason !== "invalid_input" &&
          !(scope.snapshot.format === 3 && installation.format3?.invocations) &&
          !format3Invocation?.possibleEffect()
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
              const outerDeadline = turnDeadline();
              const fallbackWall = outerDeadline === undefined ? Math.min(wallMs, RAW_FALLBACK_WITHOUT_TURN_DEADLINE_MS) : wallMs;
              const fallbackDeadline = Math.min(Date.now() + fallbackWall, outerDeadline ?? Infinity);
              const execute = fallback.execute;
              fallbackValue = await runCodeHookHostPhase(fallbackDeadline, context.abortSignal, async ({ signal }) => {
                const value = contract.json(await executeRaw(
                  target, execute, rawInput, "fallback", `${context.toolCallId}/fallback`,
                  () => !signal.aborted && Date.now() < fallbackDeadline, signal,
                ));
                if (contract.utf8Bytes(canonicalJson(value)) <= limits.outputBytes &&
                    (!output || (await output(value)) === true)) return { value };
                return undefined;
              });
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

/** Executes the single entry under the existing fenced raw tool route and owner reply policy. */
export function bindFormat3CodeFlow(options: {
  snapshot: Format3CodeExecutionSnapshot;
  sessionId: string;
  installation: CodeToolInstallation;
  access: ReturnType<typeof codeToolAccess>;
  bundle: CodeBundle;
  raw: ToolSet;
  emit: SnapshotEmitter;
  turnDeadline: () => number | undefined;
}) {
  const { snapshot, sessionId, installation, access, bundle, raw, emit, turnDeadline } = options;
  const flow = snapshot.content.code.flow;
  const policy = installation.format3?.flow;
  const runFormat3 = installation.runner.runFormat3;
  if (!flow) return undefined;
  if (!policy || !runFormat3) codeSnapshotError("The installed format 3 code flow is unavailable.");
  const entry = Object.freeze({ file: flow.file, export: flow.export });
  const calls = flow.calls;
  return async (
    parent: { turnId: string; runId: string },
    input: unknown,
    turnSignal: AbortSignal | undefined,
    beforeDelivery: () => Promise<void>,
    toolBudget: object,
  ) => {
    const invocationId = parent.runId;
    const fail = (reason: CodeRunFailure["reason"]): never => {
      throw new CodeFlowError({ surface: "flow", path: "fail_closed", reason });
    };
    const ownerDeadline = turnDeadline();
    const guestDeadline = Date.now() + (installation.limits.wallMs ?? DEFAULT_CODE_WALL_MS);
    const deadlineAtMs = Math.min(guestDeadline, ownerDeadline ?? Infinity);
    const controller = new AbortController();
    const signal = turnSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, turnSignal]);
    const wall = createCodeInvocationWall(guestDeadline, ownerDeadline, signal);
    let invocation: ReviewerCodeInvocation;
    const allowed = async () => {
      signal.throwIfAborted();
      if (await policy.authorize(invocation) !== true) fail("authorization_lost");
      signal.throwIfAborted();
    };
    const checked = async () => {
      signal.throwIfAborted();
      await Promise.all([access.current(signal), allowed()]);
      signal.throwIfAborted();
    };
    let toolSequence = 0;
    let childSequence = 0;
    async function callRaw(name: string, args: Json, childSignal?: AbortSignal): Promise<CodeToolCallResult> {
      const callSignal = childSignal ? AbortSignal.any([wall.timing.signal, childSignal]) : wall.timing.signal;
      const target = Object.hasOwn(raw, name) ? raw[name] : undefined;
      if (!calls.includes(name) || !target?.execute || target.needsApproval) return { status: "error", reason: "denied" };
      if (callSignal.aborted) return { status: "error", reason: "expired" };
      try {
        // The tool's own route asks for the turn's authority right before it acts and before it shows the result.
        await allowed();
        const execute = target.execute;
        const rawInput = contract.json(args);
        const use = async (abortSignal: AbortSignal | undefined) => {
          abortSignal?.throwIfAborted();
          return execute(rawInput, {
            toolCallId: childSignal ? `${invocationId}/flow/agent/${childSequence++}` : `${invocationId}/flow/${toolSequence++}`,
            messages: [], context: undefined, abortSignal,
            [RAW_CALL]: { route: "code", open: () => !callSignal.aborted },
          } as ScopedContext);
        };
        const value = contract.json(await executeWithToolBudget(toolBudget, name, callSignal, use));
        await allowed();
        callSignal.throwIfAborted();
        return { status: "ok", value };
      } catch {
        return { status: "error", reason: callSignal.aborted ? "expired" : "denied" };
      }
    }
    let host: Awaited<ReturnType<typeof openCodeInvocation>> | undefined;
    let checkedInput: Json;
    try {
      checkedInput = contract.json(input);
    } catch {
      wall.close();
      return fail("invalid_input");
    }
    try {
      const started = Date.now();
      const result = await wall.run(async () => {
        const store = installation.format3?.invocations;
        await access.current(wall.timing.signal);
        wall.timing.signal.throwIfAborted();
        invocation = await prepareCodeInvocation({
          snapshot, sessionId, ...parent, invocationId, door: "code_flow", entry, calls,
          signal: wall.timing.signal, ownerSignal: turnSignal,
          assertCurrent: checked,
        }, checkedInput, store);
        host = await openCodeInvocation(invocation, flow, installation.compileSchema.bind(installation),
          installation.format3?.agents, (name, args) => callRaw(name, args), callRaw, wall.admitAgent, store);
        wall.timing.signal.throwIfAborted();
        const result = runnerResult(await runFormat3(bundle, entry, checkedInput, host.broker, {
          cpuMs: installation.limits.cpuMs, memoryBytes: installation.limits.memoryBytes,
          outputBytes: installation.limits.outputBytes, deadlineAtMs,
        }, wall.timing, invocation.inputs));
        if (result.status === "ok") await host.seal();
        return result;
      });
      wall.close();
      if (host?.hasPending()) return fail("execution_failed");
      host?.close();
      host = undefined;
      if (result.status !== "ok") return fail(result.reason);
      if (contract.utf8Bytes(canonicalJson(result.value)) > installation.limits.outputBytes) return fail("result_too_large");
      const disclose = async () => {
        const value = await policy.disclose(invocation, contract.json(result.value));
        return value === undefined ? fail("authorization_lost") : contract.json(value);
      };
      await checked();
      const output = await disclose();
      await emit({
        type: "harness.snapshot.code_run",
        metadata: { bundleHash: bundle.hash, durationMs: Date.now() - started, outcome: "ok" },
      });
      await beforeDelivery();
      if (contract.digest(await disclose()) !== contract.digest(output)) return fail("authorization_lost");
      await checked();
      const text = typeof output === "string" ? output
        : output !== null && typeof output === "object" && !Array.isArray(output) && typeof output.text === "string"
          ? output.text : "";
      return { text, output };
    } catch (error) {
      if (error instanceof CodeFlowError) throw error;
      return fail(wall.timing.signal.aborted || wall.timing.remainingMs() <= 0 ? "deadline_exceeded" : "authorization_lost");
    } finally {
      controller.abort();
      host?.close();
      wall.close();
    }
  };
}
