import { Ajv } from "ajv";
import type { LanguageModel } from "ai";
import * as contract from "./harness-contract-v1/harness.js";
import { HarnessInputError, LittleHarnessError } from "./errors.js";
import { isParkedToolOutput } from "./execution/park-resume.js";
import {
  assertSnapshotRegistry,
  type CodeToolInstallation,
  type HarnessExecutionSnapshot,
  type HarnessSnapshotRegistry,
  type SnapshotContext,
  type SnapshotDigest,
  type SnapshotEmitter,
} from "./execution-snapshot.js";
import type {
  CodeBundle,
  CodeEntryPoint,
  CodeFallbackDecision,
  CodeHookInputs,
  CodeHookPoint,
  CodeOutputFiller,
  CodeResultShaper,
  CodeRunner,
  CodeRunnerResult,
  CodeRunLimits,
  CodeSnapshotPins,
  DeclaredOutput,
  FilledCodeOutput,
  HarnessCodeExecutionSnapshot,
  HarnessCodeVersionContent,
} from "./reviewer-code-contract.js";

type Json = contract.Json;
type HookSnapshot = HarnessCodeExecutionSnapshot<Record<string, never>>;
type HookCode = HookSnapshot["content"]["code"];
type ToolSurface = Extract<CodeFallbackDecision, { surface: "afterToolResult" }>;
type ReplySurface = Extract<CodeFallbackDecision, { surface: "beforeReply" }>;
type CodeHookReply = { text: string; declaredOutput?: FilledCodeOutput };
const MAX_WINDOW_MS = 1_000;
const MAX_USER_BYTES = 4_096;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_EMITTED_BYTES = 64 * 1024;
const ERRORS = new Set([
  "authorization_lost", "cpu_limit", "execution_failed", "invalid_input", "invalid_output",
  "memory_limit", "resource_limit", "result_too_large", "runner_unavailable", "tool_denied",
]);

/** A refusal contains a stable host decision and no candidate or tool payload. */
export class HarnessCodeHookError extends LittleHarnessError {
  readonly decision: ToolSurface | ReplySurface;

  constructor(decision: ToolSurface | ReplySurface) {
    super(`Harness code hook ${decision.surface} refused delivery (${decision.reason}).`, "harness_code_hook", decision);
    this.name = "HarnessCodeHookError";
    this.decision = decision;
  }
}

export type CodeToolResultPolicy = {
  /** Require the installed shaper, including when it is missing from a version. */
  required?: boolean;
  /** Allow ordinary delivery on failure. The raw result must also pass authorizeResult unchanged. */
  allowUnshaped?: boolean;
  /** Return the projection that may enter this shaper, or undefined to withhold it. */
  projectResult(result: Json): Json | undefined;
  /** Return the current permitted replacement, or undefined to withhold it. */
  authorizeResult(result: Json): Json | undefined;
};

export type HarnessCodeHooksOptions = {
  /** Qualified host adapter. Hooks have no tool capabilities. */
  runner: CodeRunner;
  /** Every call must provide independent isolation for one message-bearing invocation. */
  createFreshRunner?: () => CodeRunner;
  limits: Omit<CodeRunLimits, "deadlineAtMs"> & { wallMs?: number };
  toolchain: Record<"compilerHash" | "compilerOptionsHash" | "runnerAbiHash" | "typesModuleHash", SnapshotDigest>;
  policy: Record<"capabilityPolicyHash" | "fallbackPolicyHash" | "flowPolicyHash" | "limitsPolicyHash", SnapshotDigest>;
  declaredOutputs: Readonly<Record<string, DeclaredOutput>>;
  /** Compile approved owner schemas. Defaults to the registry compiler, then to Ajv. */
  compileSchema?: CodeToolInstallation["compileSchema"];
  tools?: Readonly<Record<string, CodeToolResultPolicy>>;
  /** Applies current caller authority and owner's data policy before lending the latest text. */
  allowUserMessage?: (tool: string, text: string) => boolean;
  reply: {
    /** Requires a typed selection and disables the ordinary chat route. */
    requireTyped?: boolean;
    /** Project the default loop's inert draft before it crosses into the runner. */
    projectDraft(draft: Readonly<{ text: string }>): Json | undefined;
    /** Return authorized ordinary chat text, possibly redacted, or undefined to close this path. */
    authorizeChat(text: string): string | undefined;
    /** Authorize the checked owner declaration and value at the presentation boundary. */
    authorizeOutput(output: Readonly<FilledCodeOutput>): boolean;
  };
  /** Fetch immutable ESM by the pinned bundle identity from an owner-controlled store. */
  loadModules(bundleHash: SnapshotDigest): Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  /** Bind the exact snapshot to the live installation, revision, deployment and caller authority. */
  assertCurrent(snapshot: HookSnapshot, sessionId: string): void | Promise<void>;
};

const installed = new WeakMap<object, HarnessCodeHooks["prepare"]>();
const managedTurnChecks = new WeakMap<PreparedCodeHooks, () => Promise<void>>();
const kinds = ["card", "table", "file", "form", "document_edit", "page_ui_tool", "none"];

function fail(message: string): never {
  throw new HarnessInputError(message);
}

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object"
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function exactHashes(value: Record<string, SnapshotDigest>, keys: string[]): SnapshotDigest {
  const raw = contract.object(value, "/installation", keys);
  for (const key of keys) contract.hash(raw[key], `/installation/${key}`);
  return contract.digest(raw);
}

function jsonBytes(value: Json): number {
  // Canonical JSON changes key order only; its UTF-8 byte count is the same.
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function boundedJson(value: unknown, bytes: number): Json {
  const checked = contract.json(value);
  if (jsonBytes(checked) > bytes) fail("Harness code hook JSON exceeds its byte limit.");
  return checked;
}

function canonicalPath(path: string): boolean {
  return path.length <= 512 && path.split("/").every((part) =>
    /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..") && path.endsWith(".ts");
}

function outputName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(value);
}

function checkedEntry(raw: Record<string, unknown>, files: HookCode["files"]): void {
  if (typeof raw.file !== "string" || !Object.hasOwn(files, raw.file) ||
      typeof raw.export !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(raw.export)) {
    fail("A hook entry must name a version source and an export.");
  }
}

function runResult(value: unknown, outputBytes: number): CodeRunnerResult {
  try {
    const raw = contract.object(value, "/runnerResult", ["status", "value", "reason", "cancellation"]);
    if (raw.status === "ok" && Object.keys(raw).length === 2 && Object.hasOwn(raw, "value")) {
      const checked = contract.json(raw.value);
      return jsonBytes(checked) <= outputBytes
        ? { status: "ok", value: checked }
        : { status: "fallback", reason: "result_too_large" };
    }
    if (raw.status === "fallback" && raw.reason === "deadline_exceeded" && Object.keys(raw).length === 3 &&
        (raw.cancellation === "confirmed" || raw.cancellation === "unconfirmed")) {
      return { status: "fallback", reason: raw.reason, cancellation: raw.cancellation };
    }
    if (raw.status === "fallback" && Object.keys(raw).length === 2 && ERRORS.has(raw.reason as string)) {
      return { status: "fallback", reason: raw.reason } as CodeRunnerResult;
    }
  } catch {
    // A malformed result and runner details both stay at the host boundary.
  }
  return { status: "fallback", reason: "invalid_output" };
}

async function runHook(options: {
  runner: () => CodeRunner;
  bundle: CodeBundle;
  entry: CodeEntryPoint;
  input: Json;
  limits: Readonly<CodeRunLimits>;
  signal: AbortSignal | undefined;
  current: () => Promise<void>;
}): Promise<CodeRunnerResult> {
  const { runner, bundle, entry, input, limits, signal, current } = options;
  const timeout: CodeRunnerResult = { status: "fallback", reason: "deadline_exceeded", cancellation: "unconfirmed" };
  const unauthorized: CodeRunnerResult = { status: "fallback", reason: "authorization_lost" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  const expired = () => Date.now() >= limits.deadlineAtMs;
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) return expired() ? timeout : unauthorized;
    if (expired()) return timeout;
    const end = new Promise<CodeRunnerResult>((resolve) => {
      timer = setTimeout(() => resolve(timeout), Math.max(0, limits.deadlineAtMs - Date.now()));
      onAbort = () => resolve(expired() ? timeout : unauthorized);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const invoke = async (): Promise<CodeRunnerResult> => {
      try {
        await current();
      } catch {
        return unauthorized;
      }
      if (!active || expired()) return timeout;
      if (signal?.aborted) return unauthorized;
      try {
        const result = await runner().run(bundle, entry, input, Object.freeze({
          callTool: async () => ({ status: "error", reason: active && !expired() && !signal?.aborted ? "denied" : "expired" } as const),
        }), limits);
        if (signal?.aborted) return expired() ? timeout : unauthorized;
        return expired() ? timeout : runResult(result, limits.outputBytes);
      } catch {
        return { status: "fallback", reason: "execution_failed" };
      }
    };
    return await Promise.race([end, invoke()]);
  } finally {
    active = false;
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Install the hook surfaces for an owner registry. Format 1 turns keep their existing path. */
export function createHarnessCodeHooks(registry: HarnessSnapshotRegistry, options: HarnessCodeHooksOptions) {
  assertSnapshotRegistry(registry);
  if (!registry.hasCodeToolInstallation) registry.assertNativeCodeRegistry();
  const managed = registry.capabilityPins !== undefined;
  const {
    runner, createFreshRunner, loadModules, assertCurrent, allowUserMessage,
  } = options;
  const replyPolicy = Object.freeze({ ...options.reply });
  const toolPolicies = new Map(Object.entries(options.tools ?? {}).map(([name, policy]) =>
    [name, Object.freeze({ ...policy })]));
  const limits = options.limits;
  const wallMs = contract.integer(limits.wallMs ?? MAX_WINDOW_MS, "/limits/wallMs", 1, MAX_WINDOW_MS);
  const runLimits = {
    cpuMs: contract.integer(limits.cpuMs, "/limits/cpuMs", 1),
    memoryBytes: contract.integer(limits.memoryBytes, "/limits/memoryBytes", 1),
    outputBytes: contract.integer(limits.outputBytes, "/limits/outputBytes", 1, MAX_EMITTED_BYTES),
  };
  const toolchainHash = exactHashes(options.toolchain, ["compilerHash", "compilerOptionsHash", "runnerAbiHash", "typesModuleHash"]);
  const limitsPolicyHash = contract.digest({ owner: contract.hash(options.policy.limitsPolicyHash, "/policy/limitsPolicyHash"), ...runLimits, wallMs });
  const fallbackPolicyHash = contract.digest({
    owner: contract.hash(options.policy.fallbackPolicyHash, "/policy/fallbackPolicyHash"),
    typed: replyPolicy.requireTyped ?? false,
    tools: Object.fromEntries([...toolPolicies].map(([name, policy]) =>
      [name, { required: policy.required ?? false, allowUnshaped: policy.allowUnshaped ?? false }])),
  });
  const installedCompiler = options.compileSchema ?? registry.codeHookSchemaCompiler;
  const capabilityPolicyHash = contract.digest({
    owner: contract.hash(options.policy.capabilityPolicyHash, "/policy/capabilityPolicyHash"),
    toolPolicy: registry.codeHookToolPolicyHash ?? null,
    schemaCompiler: installedCompiler === undefined ? "ajv:8.20.0" : "host",
  });
  const policyHash = exactHashes({
    ...options.policy, capabilityPolicyHash, fallbackPolicyHash, limitsPolicyHash,
  }, ["capabilityPolicyHash", "fallbackPolicyHash", "flowPolicyHash", "limitsPolicyHash"]);
  const declarations = freezeJson(contract.json(options.declaredOutputs)) as unknown as Readonly<Record<string, DeclaredOutput>>;
  contract.object(declarations, "/declaredOutputs");
  const declaredOutputsHash = contract.digest(declarations);
  const ajv = installedCompiler === undefined ? new Ajv({ strictSchema: true, ownProperties: true }) : undefined;
  const compileSchema: CodeToolInstallation["compileSchema"] =
    installedCompiler ?? ((schema) => {
      const validate = ajv!.compile(schema);
      return (value) => validate(value) === true;
    });
  const validators = new Map<string, ReturnType<typeof compileSchema>>();
  for (const [name, declaration] of Object.entries(declarations)) {
    contract.object(declaration, "/declaredOutput", ["name", "schema", "kind"]);
    if (!outputName(name) || declaration.name !== name || !kinds.includes(declaration.kind))
      fail("Invalid owner declared output.");
    try {
      contract.object(declaration.schema, "/declaredOutput/schema");
      const validate = compileSchema(declaration.schema);
      if (typeof validate !== "function") fail("The installed schema compiler did not return a validator.");
      validators.set(name, validate);
    } catch {
      fail("Invalid owner declared output schema.");
    }
  }

  const validateCode = (value: unknown, base: HarnessExecutionSnapshot): HookCode => {
    const code = contract.object(value, "/code", ["files", "tools", "shapers", "outputs", "flow"]);
    if (!Array.isArray(code.tools) || code.tools.length || Object.hasOwn(code, "flow"))
      fail("This installation supports code hooks only.");
    const files = contract.object(code.files, "/code/files") as HookCode["files"];
    let totalBytes = 0;
    if (Object.keys(files).length > 32) fail("Too many hook source files.");
    for (const [path, value] of Object.entries(files)) {
      if (!canonicalPath(path)) fail("Invalid hook source path.");
      const bytes = contract.utf8Bytes(contract.text(value, "/code/files", 65_536));
      totalBytes += bytes;
      if (bytes > 65_536 || totalBytes > 262_144) fail("Hook source exceeds its byte limit.");
    }

    if (!Array.isArray(code.shapers) || !Array.isArray(code.outputs) || code.outputs.length > 1)
      fail("Expected a shaper list and at most one output filler.");
    const shapers = new Set<string>();
    for (const value of code.shapers) {
      const raw = contract.object(value, "/code/shapers", ["tool", "file", "export"]);
      checkedEntry(raw, files);
      if (typeof raw.tool !== "string" || shapers.has(raw.tool) ||
          !Object.hasOwn(base.content.tools, raw.tool) || !base.content.tools[raw.tool]?.enabled ||
          raw.tool === "load_skill" || !toolPolicies.has(raw.tool)) {
        fail("Each result shaper must name a unique enabled tool with installed result policy.");
      }
      shapers.add(raw.tool);
    }
    for (const [name, toolPolicy] of toolPolicies) {
      if (Object.hasOwn(base.content.tools, name) && base.content.tools[name]?.enabled &&
          toolPolicy.required && !shapers.has(name)) fail("An enabled tool requires its installed result shaper.");
    }
    if (replyPolicy.requireTyped && code.outputs.length === 0) fail("An owner-required output needs its filler.");
    for (const value of code.outputs) {
      const raw = contract.object(value, "/code/outputs", ["file", "export", "outputs"]);
      checkedEntry(raw, files);
      if (!Array.isArray(raw.outputs) || !raw.outputs.length || new Set(raw.outputs).size !== raw.outputs.length ||
          raw.outputs.some((name) => !outputName(name) || !validators.has(name))) {
        fail("A filler needs distinct owner-declared output choices.");
      }
    }
    return code as unknown as HookCode;
  };

  function pins(code: HookCode, modules: Readonly<Record<string, string>>): CodeSnapshotPins {
    const paths = Object.keys(code.files);
    if (Object.keys(modules).length !== paths.length || paths.some((path) => !Object.hasOwn(modules, path)))
      fail("Code snapshot source and artifact paths differ.");
    let artifactBytes = 0;
    const files = Object.fromEntries(paths.map((path) => {
      const source = code.files[path]!;
      const artifact = contract.text(modules[path], "/code/modules", 262_144);
      artifactBytes += contract.utf8Bytes(artifact);
      if (artifactBytes > 1_048_576) fail("Hook artifacts exceed their byte limit.");
      return [path, { sourceHash: contract.textDigest(source), artifactHash: contract.textDigest(artifact) }];
    }));
    const sourceHash = contract.digest(Object.fromEntries(paths.map((path) => [path, files[path]!.sourceHash])));
    const artifactHash = contract.digest(Object.fromEntries(paths.map((path) => [path, files[path]!.artifactHash])));
    const bundleHash = contract.digest({ sourceHash, artifactHash, toolchainHash });
    return { files, sourceHash, artifactHash, toolchainHash, bundleHash, policyHash, declaredOutputsHash };
  }

  function assemble(base: HarnessExecutionSnapshot, code: HookCode, codePins: CodeSnapshotPins): HookSnapshot {
    const identity = {
      format: 2 as const,
      content: { ...base.content, harnessFormat: 2 as const, code },
      registryHash: base.registryHash,
      envelopeHash: base.envelopeHash,
      modelDecision: base.modelDecision,
      pins: { ...base.pins, code: codePins },
    };
    return freezeJson({ ...identity, executionHash: contract.digest(identity), warnings: [...base.warnings] });
  }

  const api = {
    registry,
    matchesSnapshot(input: unknown): boolean {
      const pins = ownField(input, "pins");
      const code = ownField(pins, "code");
      return ownField(code, "policyHash") === policyHash;
    },
    /** Stamp a hook block onto already admitted format 1 content, using owner-compiled artifacts. */
    async snapshot(
      content: HarnessCodeVersionContent<Record<string, never>>,
      context: SnapshotContext,
      modules: Readonly<Record<string, string>>,
      warnings: HarnessExecutionSnapshot["warnings"] = [],
    ): Promise<HookSnapshot> {
      const { harnessFormat, code, ...rest } = contract.json(content) as unknown as typeof content;
      if (harnessFormat !== 2) fail("Expected format 2 hook content.");
      const base = await registry.snapshot({ ...rest, harnessFormat: 1 }, context, warnings);
      const checked = validateCode(code, base);
      return assemble(base, checked, pins(checked, contract.object(modules, "/code/modules") as typeof modules));
    },
    async prepare(input: unknown, model: LanguageModel, sessionId: string, emit: SnapshotEmitter) {
      registry.assertNativeCodeRegistry();
      return prepare(input, model, sessionId, emit);
    },
  };

  async function prepare(input: unknown, model: LanguageModel, sessionId: string, emit: SnapshotEmitter) {
    const raw = registry.readCodeHookSnapshot(input, model);
    const { code, ...rest } = raw.content;
    if (rest.harnessFormat !== 2) fail("Expected format 2 hook content.");
    const base = await registry.snapshot({ ...rest, harnessFormat: 1 }, {
      model, modelDecision: raw.modelDecision, toolState: raw.pins.toolState, memorySnapshot: raw.pins.memorySnapshot,
    }, raw.warnings);
    const checked = validateCode(code, base);
    const codePins = raw.pins.code;
    if (codePins.toolchainHash !== toolchainHash || codePins.policyHash !== policyHash ||
        codePins.declaredOutputsHash !== declaredOutputsHash)
      fail("The installed code policy, toolchain or declared output pin changed.");
    const bundleHash = contract.hash(codePins.bundleHash, "/pins/code/bundleHash");
    const current = async () => {
      if (managed) await registry.current(raw);
      await assertCurrent(raw, sessionId);
    };
    if (!managed) await registry.verify(base, model);
    await current();
    let artifacts: unknown;
    try {
      artifacts = await loadModules(bundleHash);
    } catch {
      fail("The pinned hook artifacts are unavailable.");
    }
    const modules = freezeJson(contract.json(artifacts, "/code/modules")) as Readonly<Record<string, string>>;
    contract.object(modules, "/code/modules");
    const expected = assemble(base, checked, pins(checked, modules));
    if (contract.digest(raw) !== contract.digest(expected)) fail("Code snapshot pins or execution identity changed.");
    await current();
    const shapers = new Map(checked.shapers.map((shaper) => [shaper.tool, shaper]));
    const filler = checked.outputs[0];
    const protectsContent = shapers.size > 0 || filler !== undefined ||
      [...toolPolicies.keys()].some((name) => Object.hasOwn(base.content.tools, name) && base.content.tools[name]?.enabled);
    const bundle = Object.freeze({ hash: bundleHash, modules });
    return {
      base, snapshot: expected, scope: Object.freeze({ snapshot: expected, sessionId }), bundle,
      hooks: makeHooks({ base, current, emit, shapers, filler, protectsContent, executionHash: expected.executionHash, bundle }),
    };
  }

  function makeHooks(cfg: {
    base: HarnessExecutionSnapshot;
    current: () => Promise<void>;
    emit: SnapshotEmitter;
    shapers: Map<string, CodeResultShaper>;
    filler: CodeOutputFiller | undefined;
    protectsContent: boolean;
    executionHash: SnapshotDigest;
    bundle: CodeBundle;
  }) {
    let signal: AbortSignal | undefined;
    let deadlineAtMs = Infinity;
    let latestUserText: (() => string | undefined) | undefined;
    const checkCurrent = async (surface: CodeHookPoint) => {
      try {
        signal?.throwIfAborted();
        if (!managed) await registry.current(cfg.base);
        await cfg.current();
        if (managed) {
          const check = managedTurnChecks.get(hooks);
          if (!check) fail("Managed code hooks require an authorized snapshot turn.");
          await check();
        }
        signal?.throwIfAborted();
      } catch {
        throw new HarnessCodeHookError({ surface, path: "fail_closed", reason: "authorization_lost" });
      }
    };
    const trace = (surface: CodeHookPoint, started: number, fallback?: CodeFallbackDecision, result?: CodeRunnerResult) =>
      cfg.emit({
        type: "harness.snapshot.hook",
        metadata: {
          executionHash: cfg.executionHash, surface, bundleHash: cfg.bundle.hash,
          durationMs: Math.max(0, Date.now() - started), outcome: fallback ? "fallback" : "applied",
          ...(fallback ? { fallback } : {}),
          ...(result?.status === "fallback" && result.reason === "deadline_exceeded"
            ? { cancellation: result.cancellation } : {}),
        },
      });
    const invoke = async (surface: CodeHookPoint, entry: CodeEntryPoint, input: unknown, started: number, fresh = false) => {
      let checked: Json;
      try {
        checked = boundedJson(input, MAX_INPUT_BYTES);
      } catch {
        return { status: "fallback", reason: "invalid_input" } as const;
      }
      return runHook({
        runner: fresh ? createFreshRunner! : () => runner, bundle: cfg.bundle,
        entry: Object.freeze({ file: entry.file, export: entry.export }), input: checked, signal,
        limits: Object.freeze({ ...runLimits, deadlineAtMs: Math.min(started + wallMs, deadlineAtMs) }),
        current: () => checkCurrent(surface),
      });
    };
    const authorizedResult = (policy: CodeToolResultPolicy, value: Json) => {
      try {
        const result = boundedJson(policy.authorizeResult(contract.json(value)), runLimits.outputBytes);
        return isParkedToolOutput(result) ? undefined : result;
      } catch {
        return undefined;
      }
    };
    const authorizedUserMessage = (tool: string) => {
      if (!createFreshRunner || !allowUserMessage) return undefined;
      try {
        const text = latestUserText?.();
        return text !== undefined && contract.utf8Bytes(text) <= MAX_USER_BYTES && allowUserMessage(tool, text)
          ? text
          : undefined;
      } catch {
        return undefined;
      }
    };
    const authorizedChat = (text: string | undefined) => {
      if (text === undefined || replyPolicy.requireTyped) return undefined;
      try {
        const value = replyPolicy.authorizeChat(text);
        return typeof value === "string" ? boundedJson(value, MAX_EMITTED_BYTES) as string : undefined;
      } catch {
        return undefined;
      }
    };
    const prepareReply = (reply: CodeHookReply, draft: string | undefined, started: number) => ({
      ...reply,
      async confirmDelivery() {
        try {
          await checkCurrent("beforeReply");
          const output = reply.declaredOutput;
          if (output ? !replyPolicy.authorizeOutput(output) : authorizedChat(draft) !== reply.text) {
            throw new HarnessCodeHookError({ surface: "beforeReply", path: "fail_closed", reason: "authorization_lost" });
          }
        } catch {
          const decision = { surface: "beforeReply", path: "fail_closed", reason: "authorization_lost" } as const;
          await trace("beforeReply", started, decision);
          throw new HarnessCodeHookError(decision);
        }
      },
    });
    const hooks = {
      protectsContent: cfg.protectsContent,
      current: cfg.current,
      start(turn: { signal: AbortSignal | undefined; deadlineAtMs: number; latestUserText: () => string | undefined }) {
        signal = turn.signal;
        deadlineAtMs = turn.deadlineAtMs;
        latestUserText = turn.latestUserText;
      },
      assertToolCurrent: () => checkCurrent("afterToolResult"),
      safeToolError(error: unknown): Error {
        return error instanceof HarnessCodeHookError ? error : new HarnessCodeHookError({
          surface: "afterToolResult", path: "fail_closed", reason: "execution_failed",
        });
      },
      protectsTool(name: string): boolean {
        return toolPolicies.has(name);
      },
      async afterToolResult(tool: string, raw: unknown, disclose?: (value: Json) => Promise<void>): Promise<Json> {
        const surface = "afterToolResult" as const;
        const policy = toolPolicies.get(tool)!;
        const refused = { surface, path: "fail_closed", reason: "authorization_lost" } as const;
        const confirmResult = async (candidate: Json, approved: Json, preserve = false) => {
          await checkCurrent(surface);
          if (disclose) {
            try {
              await disclose(approved);
            } catch {
              throw new HarnessCodeHookError(refused);
            }
            await checkCurrent(surface);
          }
          const current = authorizedResult(policy, candidate);
          if (current === undefined ||
              ((disclose || preserve) && contract.digest(current) !== contract.digest(approved))) {
            throw new HarnessCodeHookError(refused);
          }
          return current;
        };
        const entry = cfg.shapers.get(tool);
        const started = Date.now();
        let result: CodeRunnerResult = { status: "fallback", reason: "invalid_input" };
        let original: Json | undefined;
        try {
          await checkCurrent(surface);
          original = boundedJson(raw, MAX_INPUT_BYTES);
          if (!entry) {
            const screened = authorizedResult(policy, original);
            if (screened === undefined) throw new HarnessCodeHookError({ surface, path: "fail_closed", reason: "invalid_output" });
            return await confirmResult(original, screened);
          }
          const projection = policy.projectResult(contract.json(original));
          if (projection !== undefined) {
            const input: CodeHookInputs["afterToolResult"] = { tool, result: projection };
            const userMessage = authorizedUserMessage(tool);
            if (userMessage !== undefined) input.turn = { userMessage };
            result = await invoke(surface, entry, input, started, input.turn !== undefined);
          }
        } catch (error) {
          if (error instanceof HarnessCodeHookError && error.decision.reason === "authorization_lost") {
            result = { status: "fallback", reason: "authorization_lost" };
          }
        }
        try {
          await checkCurrent(surface);
        } catch {
          if (result.status !== "fallback" || result.reason !== "deadline_exceeded")
            result = { status: "fallback", reason: "authorization_lost" };
        }
        if (result.status === "ok") {
          const approved = authorizedResult(policy, result.value);
          if (approved !== undefined) {
            try {
              await trace(surface, started);
              return await confirmResult(result.value, approved);
            } catch {
              result = { status: "fallback", reason: "authorization_lost" };
            }
          } else result = { status: "fallback", reason: "invalid_output" };
        }
        let unshaped: Json | undefined;
        if (!policy.required && policy.allowUnshaped && original !== undefined &&
            result.reason !== "authorization_lost" && !signal?.aborted) {
          const approved = authorizedResult(policy, original);
          if (approved !== undefined && contract.digest(approved) === contract.digest(original)) {
            unshaped = approved;
          }
        }
        const decision: ToolSurface = { surface, reason: result.reason, path: unshaped === undefined ? "fail_closed" : "unshaped_result" };
        await trace(surface, started, decision, result);
        if (unshaped === undefined) throw new HarnessCodeHookError(decision);
        try {
          return await confirmResult(unshaped, unshaped, true);
        } catch (error) {
          await trace(surface, started, refused);
          throw error;
        }
      },
      async beforeReply(text: string | undefined) {
        const surface = "beforeReply" as const;
        const started = Date.now();
        let result: CodeRunnerResult = { status: "fallback", reason: "invalid_input" };
        try {
          await checkCurrent(surface);
          if (!cfg.filler) {
            const approved = authorizedChat(text);
            if (approved === undefined) throw new HarnessCodeHookError({ surface, path: "fail_closed", reason: "invalid_output" });
            await checkCurrent(surface);
            return prepareReply({ text: approved }, text, started);
          }
          const projection = text === undefined ? undefined : replyPolicy.projectDraft({ text });
          if (projection !== undefined)
            result = await invoke(surface, cfg.filler, { draftReply: projection } satisfies CodeHookInputs["beforeReply"], started);
        } catch (error) {
          if (!cfg.filler) throw error;
          if (error instanceof HarnessCodeHookError && error.decision.reason === "authorization_lost")
            result = { status: "fallback", reason: "authorization_lost" };
        }
        try {
          await checkCurrent(surface);
        } catch {
          if (result.status !== "fallback" || result.reason !== "deadline_exceeded")
            result = { status: "fallback", reason: "authorization_lost" };
        }
        if (result.status === "ok") {
          try {
            if (result.value === null) {
              const approved = authorizedChat(text);
              if (approved !== undefined) {
                await trace(surface, started);
                await checkCurrent(surface);
                return prepareReply({ text: approved }, text, started);
              }
            } else {
              const selected = contract.object(result.value, "/selection", ["output", "value"]);
              const name = selected.output;
              const value = selected.value as Json;
              if (outputName(name) && cfg.filler?.outputs.includes(name) && Object.hasOwn(selected, "value")) {
                const declaration = declarations[name]!;
                const declaredOutput = freezeJson({ name: declaration.name, kind: declaration.kind, value });
                // The result is presentation data. An app's edit or UI action has a separate boundary.
                if ((declaration.kind !== "none" || value === null) && (await validators.get(name)!(value)) === true) {
                  await checkCurrent(surface);
                  if (replyPolicy.authorizeOutput(declaredOutput)) {
                    await trace(surface, started);
                    await checkCurrent(surface);
                    return prepareReply({ text: "", declaredOutput }, text, started);
                  }
                }
              }
            }
            result = { status: "fallback", reason: "invalid_output" };
          } catch (error) {
            result = { status: "fallback", reason: error instanceof HarnessCodeHookError ? "authorization_lost" : "invalid_output" };
          }
        }
        const chat = result.reason === "authorization_lost" || signal?.aborted ? undefined : authorizedChat(text);
        const decision: ReplySurface = { surface, reason: result.reason, path: chat === undefined ? "fail_closed" : "chat_message" };
        await trace(surface, started, decision, result);
        if (chat === undefined) throw new HarnessCodeHookError(decision);
        await checkCurrent(surface);
        return prepareReply({ text: chat }, text, started);
      },
    };
    return hooks;
  }

  installed.set(api, prepare);
  return Object.freeze(api);
}

export type HarnessCodeHooks = ReturnType<typeof createHarnessCodeHooks>;
export type PreparedCodeHooks = Awaited<ReturnType<HarnessCodeHooks["prepare"]>>["hooks"];

/** Managed preparation belongs to the SDK turn path. */
export function prepareCodeHookTurn(installation: HarnessCodeHooks, ...args: Parameters<HarnessCodeHooks["prepare"]>) {
  const prepare = installed.get(installation);
  if (!prepare) fail("Format 2 code hooks require the corresponding owner installation.");
  return prepare(...args);
}

/** Bind the existing code and managed checks after the SDK admits the turn. */
export function bindManagedCodeHookTurn(hooks: PreparedCodeHooks, checkCurrent: () => Promise<void>): void {
  managedTurnChecks.set(hooks, checkCurrent);
}

export function assertInstalledCodeHooks(value: unknown, registry: HarnessSnapshotRegistry): asserts value is HarnessCodeHooks {
  if (!value || typeof value !== "object" || !installed.has(value) || (value as HarnessCodeHooks).registry !== registry)
    fail("Format 2 code hooks require the corresponding owner installation.");
}
